import assert from 'node:assert/strict';
import test from 'node:test';
import type { Analysis } from '../src/analyze.ts';
import type { RuleId } from '../src/rules.ts';
import { formatIso, formatWall } from '../src/time.ts';
import { calendar, newYork, oldNewYork, rules, run, vevent, walls } from './helpers.ts';

const NY = ';TZID=America/New_York:';
const find = (a: Analysis, rule: RuleId) => a.findings.filter((f) => f.rule === rule);
const only = (a: Analysis, rule: RuleId) => {
  const found = find(a, rule);
  assert.equal(found.length, 1, `${rule} in ${JSON.stringify(a.findings, null, 1)}`);
  return found[0]!;
};
/** An event in New York with a correct VTIMEZONE. */
const ny = (...body: string[]) => run(calendar(...newYork, ...vevent(...body)));

test('a correct file has no findings', () => {
  const a = ny(
    `DTSTART${NY}20200106T090000`,
    `DTEND${NY}20200106T100000`,
    'RRULE:FREQ=WEEKLY;UNTIL=20201228T140000Z',
    `EXDATE${NY}20200309T090000`,
  );
  assert.deepEqual(a.findings, []);
  assert.equal(a.events[0]!.occurrences.length, 51);
});

test('vtimezone-drift: outdated rules are wrong only between the old and new change dates', () => {
  const a = run(
    calendar(
      ...oldNewYork,
      ...vevent(`DTSTART${NY}20070103T090000`, 'RRULE:FREQ=WEEKLY;UNTIL=20071226T140000Z'),
    ),
  );
  // 2007: DST began on 11 March instead of 1 April, and ended on 4 November instead of 28 October.
  const wrong = a.events[0]!.occurrences.filter((o) => o.iana!.utc !== o.utc);
  assert.deepEqual(
    wrong.map((o) => formatWall(o.wall)),
    ['2007-03-14 09:00', '2007-03-21 09:00', '2007-03-28 09:00', '2007-10-31 09:00'],
  );
  assert.equal(formatIso(wrong[0]!.utc!), '2007-03-14T14:00:00Z');
  assert.equal(formatIso(wrong[0]!.iana!.utc), '2007-03-14T13:00:00Z');
  const { message, line } = only(a, 'vtimezone-drift');
  assert.match(message, /^4 of 52 occurrences: the VTIMEZONE on line 4 .* 1 h earlier\.$/);
  assert.equal(line, 22);
});

test('vtimezone-drift: a difference outside the event dates is not reported', () => {
  const a = run(calendar(...oldNewYork, ...vevent(`DTSTART${NY}20070704T090000`)));
  assert.deepEqual(find(a, 'vtimezone-drift'), []);
});

test('vtimezone-drift: a definition covering one year goes wrong in the next', () => {
  const single = newYork.filter((l) => !l.startsWith('RRULE'));
  const a = run(
    calendar(...single, ...vevent(`DTSTART${NY}20071203T090000`, 'RRULE:FREQ=MONTHLY;COUNT=12')),
  );
  assert.match(only(a, 'vtimezone-drift').message, /^7 of 12 occurrences.*2008-04-03/);
});

test('vtimezone-drift: compares offsets, not names or the STANDARD/DAYLIGHT labels', () => {
  // IANA models Irish winter time as negative DST; files commonly label it the other way round.
  const dublin = [
    'BEGIN:VTIMEZONE',
    'TZID:Europe/Dublin',
    'BEGIN:DAYLIGHT',
    'DTSTART:19810329T010000',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
    'TZOFFSETFROM:+0000',
    'TZOFFSETTO:+0100',
    'TZNAME:Whatever',
    'END:DAYLIGHT',
    'BEGIN:STANDARD',
    'DTSTART:19961027T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0000',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];
  const a = run(
    calendar(
      ...dublin,
      ...vevent('DTSTART;TZID=Europe/Dublin:20200101T090000', 'RRULE:FREQ=DAILY;COUNT=800'),
    ),
  );
  assert.deepEqual(a.findings, []);
});

test('an Outlook definition starting in 1601 is evaluated', () => {
  const outlook = [
    'BEGIN:VTIMEZONE',
    'TZID:America/New_York',
    'BEGIN:STANDARD',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:-0400',
    'TZOFFSETTO:-0500',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:-0500',
    'TZOFFSETTO:-0400',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
  ];
  const a = run(
    calendar(...outlook, ...vevent(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=DAILY;COUNT=700')),
  );
  assert.deepEqual(a.findings, []);
});

test('RDATE and a UTC UNTIL in VTIMEZONE are honoured', () => {
  const zone = newYork.map((l) =>
    l === 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU'
      ? 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU;UNTIL=20191103T060000Z'
      : l === 'TZNAME:EST'
        ? 'RDATE:20201101T020000,20211107T020000'
        : l,
  );
  const a = run(
    calendar(...zone, ...vevent(`DTSTART${NY}20190101T090000`, 'RRULE:FREQ=WEEKLY;COUNT=160')),
  );
  assert.deepEqual(a.findings, []);
});

test('vtimezone-uncovered: the example in RFC 5545 section 4 and its erratum 3740', () => {
  const event = vevent(
    'DTSTART;TZID=America/New_York:19980312T083000',
    'DTEND;TZID=America/New_York:19980312T093000',
  );
  const block = (kind: string, start: string, from: string, to: string, rule: string[] = []) => [
    `BEGIN:${kind}`,
    `DTSTART:${start}`,
    ...rule,
    `TZOFFSETFROM:${from}`,
    `TZOFFSETTO:${to}`,
    `END:${kind}`,
  ];
  const zone = (...blocks: string[]) => [
    'BEGIN:VTIMEZONE',
    'TZID:America/New_York',
    ...blocks,
    'END:VTIMEZONE',
  ];
  const original = zone(
    ...block('STANDARD', '19981025T020000', '-0400', '-0500'),
    ...block('DAYLIGHT', '19990404T020000', '-0500', '-0400'),
  );
  const corrected = zone(
    ...block('STANDARD', '19671029T020000', '-0400', '-0500', [
      'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU;UNTIL=20061029T060000Z',
    ]),
    ...block('DAYLIGHT', '19870405T020000', '-0500', '-0400', [
      'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU;UNTIL=20060402T070000Z',
    ]),
  );
  const bad = run(calendar(...original, ...event));
  assert.match(only(bad, 'vtimezone-uncovered').message, /before the first onset.*1 h off/);
  assert.deepEqual(find(bad, 'vtimezone-drift'), []);
  assert.deepEqual(run(calendar(...corrected, ...event)).findings, []);
});

test('vtimezone-offset-chain', () => {
  const zone = newYork.map((l) => (l === 'TZOFFSETFROM:-0400' ? 'TZOFFSETFROM:-0500' : l));
  const a = run(
    calendar(...zone, ...vevent(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY;COUNT=60')),
  );
  assert.match(only(a, 'vtimezone-offset-chain').message, /STANDARD changes from -05:00/);
});

test('vtimezone-invalid', () => {
  const broken: [string, string, RegExp][] = [
    ['TZOFFSETTO:-0500', 'TZOFFSETTO:-05:00', /not a UTC offset/],
    ['TZOFFSETTO:-0500', 'X-A:1', /no TZOFFSETTO/],
    ['DTSTART:20071104T020000', 'DTSTART:20071104T020000Z', /not a local date-time/],
    ['RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'RRULE:FREQ=ANNUAL', /not a frequency/],
    ['TZNAME:EST', 'RDATE:tomorrow', /not a list/],
    ['TZID:America/New_York', 'X-A:1', /no TZID/],
  ];
  for (const [from, to, message] of broken) {
    const a = run(
      calendar(
        ...newYork.map((l) => (l === from ? to : l)),
        ...vevent(`DTSTART${NY}20200106T090000`),
      ),
    );
    assert.match(only(a, 'vtimezone-invalid').message, message);
    // The event is still placed with IANA data, and the missing definition is reported.
    assert.equal(a.events[0]!.zoneSource, 'iana');
  }
});

test('TZID problems', () => {
  const one = (start: string, ...zone: string[]) => run(calendar(...zone, ...vevent(start)));
  assert.deepEqual(rules(one('DTSTART;TZID=Europe/Berlin:20200106T090000')), ['tzid-no-vtimezone']);
  assert.deepEqual(rules(one('DTSTART;TZID=Office:20200106T090000')), ['tzid-unresolved']);
  assert.deepEqual(rules(one('DTSTART;TZID=IST:20200106T090000')), ['tzid-unresolved']);
  assert.deepEqual(rules(one('DTSTART;TZID=Europe/Berlin:20200106T090000Z')), ['tzid-on-utc']);
  const custom = newYork.map((l) => l.replace('America/New_York', 'Eastern Standard Time'));
  const a = one('DTSTART;TZID=Eastern Standard Time:20200106T090000', ...custom);
  assert.deepEqual(rules(a), ['tzid-not-iana']);
  assert.equal(formatIso(a.events[0]!.occurrences[0]!.utc!), '2020-01-06T14:00:00Z');
  const prefixed = oldNewYork.map((l) => l.replace('America/', '/example.org/1/America/'));
  const b = one('DTSTART;TZID=/example.org/1/America/New_York:20200311T090000', ...prefixed);
  assert.deepEqual(rules(b), ['vtimezone-drift']);
});

test('floating-time and utc-recurrence', () => {
  assert.deepEqual(rules(ny('DTSTART:20200106T090000')), ['floating-time']);
  assert.deepEqual(rules(ny('DTSTART:20200106T140000Z', 'RRULE:FREQ=WEEKLY;COUNT=20')), [
    'utc-recurrence',
  ]);
  assert.deepEqual(rules(ny('DTSTART:20200106T140000Z')), []);
  assert.deepEqual(rules(ny('DTSTART;VALUE=DATE:20200106', 'RRULE:FREQ=WEEKLY;COUNT=3')), []);
});

test('time-in-gap: the occurrence is moved, kept and counted (erratum 4271)', () => {
  const a = ny(`DTSTART${NY}20200307T023000`, 'RRULE:FREQ=DAILY;COUNT=3');
  const [, gap] = a.events[0]!.occurrences;
  assert.equal(a.events[0]!.occurrences.length, 3);
  assert.equal(gap!.kind, 'gap');
  assert.equal(formatIso(gap!.utc!), '2020-03-08T07:30:00Z');
  assert.match(
    only(a, 'time-in-gap').message,
    /^1 of 3 .*2020-03-08 02:30 .* reads it as 2020-03-08 03:30\.$/,
  );
});

test('occurrences that a gap moves onto each other are listed once, in order of time', () => {
  const a = ny(
    `DTSTART${NY}20200308T010000`,
    'RRULE:FREQ=DAILY;BYHOUR=1,2,3;BYMINUTE=0,30;UNTIL=20200308T235959Z',
  );
  // 02:00 and 02:30 become 03:00 and 03:30, which the rule also generates.
  assert.deepEqual(
    a.events[0]!.occurrences.map((o) => formatIso(o.utc!).slice(11, 16)),
    ['06:00', '06:30', '07:00', '07:30'],
  );
});

test('time-ambiguous: the first of the two is used', () => {
  const a = ny(`DTSTART${NY}20201031T013000`, 'RRULE:FREQ=DAILY;COUNT=3');
  assert.deepEqual(
    a.events[0]!.occurrences.map((o) => formatIso(o.utc!)),
    ['2020-10-31T05:30:00Z', '2020-11-01T05:30:00Z', '2020-11-02T06:30:00Z'],
  );
  assert.match(only(a, 'time-ambiguous').message, /1 of 3.*first, 2020-11-01T05:30:00Z/);
});

test('gaps are found with the embedded definition when the zone is not IANA', () => {
  const custom = newYork.map((l) => l.replace('America/New_York', 'Office'));
  const a = run(calendar(...custom, ...vevent('DTSTART;TZID=Office:20200308T023000')));
  assert.match(only(a, 'time-in-gap').message, /2020-03-08 03:30/);
});

test('dtstart-not-in-rule: DTSTART is kept and counts towards COUNT', () => {
  const a = ny(`DTSTART${NY}20200107T090000`, 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3');
  assert.match(only(a, 'dtstart-not-in-rule').message, /first date that does is 2020-01-13/);
  assert.deepEqual(walls(a.events[0]!), [
    '2020-01-07 09:00',
    '2020-01-13 09:00',
    '2020-01-20 09:00',
  ]);
  const never = ny(`DTSTART${NY}20200107T090000`, 'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30');
  assert.match(only(never, 'dtstart-not-in-rule').message, /generates no occurrence/);
});

test('until-type', () => {
  const cases: [string, string, boolean][] = [
    [`DTSTART${NY}20200106T090000`, '20200120T140000Z', true],
    [`DTSTART${NY}20200106T090000`, '20200120T090000', false],
    [`DTSTART${NY}20200106T090000`, '20200120', false],
    ['DTSTART;VALUE=DATE:20200106', '20200120', true],
    ['DTSTART;VALUE=DATE:20200106', '20200120T000000Z', false],
    ['DTSTART:20200106T090000', '20200120T090000', true],
    ['DTSTART:20200106T090000', '20200120T090000Z', false],
    ['DTSTART:20200106T090000Z', '20200120T090000Z', true],
  ];
  for (const [start, until, fine] of cases) {
    const a = ny(start, `RRULE:FREQ=WEEKLY;UNTIL=${until}`);
    assert.equal(find(a, 'until-type').length, fine ? 0 : 1, `${start} ${until}`);
    // Read leniently, all of them mean three occurrences.
    assert.equal(a.events[0]!.occurrences.length, 3, `${start} ${until}`);
  }
});

test('UNTIL is compared as an instant across a DST change', () => {
  // 09:00 in New York is 14:00Z before 8 March 2020 and 13:00Z after it.
  const last = (until: string) =>
    walls(ny(`DTSTART${NY}20200301T090000`, `RRULE:FREQ=WEEKLY;UNTIL=${until}`).events[0]!).at(-1);
  assert.equal(last('20200315T130000Z'), '2020-03-15 09:00');
  assert.equal(last('20200315T125959Z'), '2020-03-08 09:00');
});

test('until-drops-last-day and until-before-start', () => {
  const a = ny(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY;UNTIL=20200120T000000Z');
  assert.match(
    only(a, 'until-drops-last-day').message,
    /The occurrence at 2020-01-20 09:00 is left out/,
  );
  const b = ny(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY;UNTIL=20190101T000000Z');
  only(b, 'until-before-start');
  assert.equal(b.events[0]!.occurrences.length, 1);
});

test('short-month-skip', () => {
  const skips = (start: string, rule: string) =>
    find(ny(`DTSTART${NY}${start}T090000`, `RRULE:${rule}`), 'short-month-skip')[0]?.message;
  assert.match(skips('20200131', 'FREQ=MONTHLY;COUNT=5')!, /Day 31 .* 2020-02, 2020-04, 2020-06, /);
  assert.match(skips('20210129', 'FREQ=MONTHLY;COUNT=5')!, /Day 29 .* 2021-02, /);
  assert.match(skips('20200229', 'FREQ=YEARLY;COUNT=5')!, /2021-02, 2022-02, 2023-02, so /);
  assert.equal(skips('20200131', 'FREQ=MONTHLY;INTERVAL=12;COUNT=3'), undefined);
  assert.equal(skips('20200131', 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3'), undefined);
  assert.equal(skips('20200128', 'FREQ=MONTHLY;COUNT=3'), undefined);
});

test('unbounded-recurrence is information and names the horizon through "complete"', () => {
  const a = ny(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=YEARLY');
  assert.equal(only(a, 'unbounded-recurrence').severity, 'info');
  assert.equal(a.events[0]!.complete, false);
  // Five years from DTSTART, which is later than the as-of date: 2020 to 2024.
  assert.equal(a.events[0]!.occurrences.length, 5);
});

test('exdate-no-match says what is there instead', () => {
  const weekly = [`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY;COUNT=10'];
  const message = (exdate: string) => only(ny(...weekly, exdate), 'exdate-no-match').message;
  assert.match(message(`EXDATE${NY}20200113T100000`), /The occurrence on that day starts at 09:00/);
  assert.match(message('EXDATE;VALUE=DATE:20200113'), /It is a date, but the event has times/);
  assert.match(message('EXDATE:20200113T090000'), /It has no TZID/);
  assert.match(message(`EXDATE${NY}20200114T090000`), /any occurrence\.$/);
  // The same instant in another form is a match.
  assert.deepEqual(ny(...weekly, 'EXDATE:20200113T140000Z').findings, []);
});

test('an EXDATE far beyond the horizon is looked up, not guessed', () => {
  const forever = [`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY'];
  const good = ny(...forever, `EXDATE${NY}20400109T090000`);
  assert.deepEqual(rules(good), ['unbounded-recurrence']);
  only(ny(...forever, `EXDATE${NY}20400110T090000`), 'exdate-no-match');
  const capped = run(calendar(...newYork, ...vevent(...forever, `EXDATE${NY}20400110T090000`)), {
    maxOccurrences: 20,
  });
  assert.deepEqual(find(capped, 'exdate-no-match'), []);
  assert.equal(find(capped, 'not-evaluated').length, 2);
});

test('empty-recurrence', () => {
  only(
    ny(
      `DTSTART${NY}20200106T090000`,
      'RRULE:FREQ=WEEKLY;COUNT=2',
      `EXDATE${NY}20200106T090000,20200113T090000`,
    ),
    'empty-recurrence',
  );
});

test('RDATE adds occurrences, including periods with their own length', () => {
  const a = ny(
    `DTSTART${NY}20200106T090000`,
    'DURATION:PT1H',
    `RDATE${NY}20200110T090000,20200106T090000`,
    'RDATE;VALUE=PERIOD:20200120T140000Z/PT3H,20200121T140000Z/20200121T160000Z',
  );
  assert.deepEqual(a.findings, []);
  assert.deepEqual(
    a.events[0]!.occurrences.map((o) => [formatIso(o.utc!), (o.endUtc! - o.utc!) / 3.6e6]),
    [
      ['2020-01-06T14:00:00Z', 1],
      ['2020-01-10T14:00:00Z', 1],
      ['2020-01-20T14:00:00Z', 3],
      ['2020-01-21T14:00:00Z', 2],
    ],
  );
});

test('DTEND gives an exact length, DURATION in days a nominal one (3.8.5.3)', () => {
  const start = `DTSTART${NY}20200301T090000`;
  const ends = (length: string) =>
    ny(start, length, 'RRULE:FREQ=WEEKLY;COUNT=2').events[0]!.occurrences.map((o) =>
      formatWall(o.endWall!),
    );
  // The second occurrence, on 7-8 March for a start on 7 March, would cross the change; use a week.
  assert.deepEqual(ends(`DTEND${NY}20200308T000000`), ['2020-03-08 00:00', '2020-03-15 00:00']);
  const crossing = (length: string) =>
    formatWall(
      ny(`DTSTART${NY}20200229T090000`, length, 'RRULE:FREQ=WEEKLY;COUNT=2').events[0]!
        .occurrences[1]!.endWall!,
    );
  assert.equal(crossing(`DTEND${NY}20200301T090000`), '2020-03-08 10:00');
  assert.equal(crossing('DURATION:P1D'), '2020-03-08 09:00');
});

test('end-before-start compares instants', () => {
  only(ny(`DTSTART${NY}20200106T090000`, `DTEND${NY}20200106T080000`), 'end-before-start');
  assert.equal(
    only(ny(`DTSTART${NY}20200106T090000`, `DTEND${NY}20200106T090000`), 'end-before-start')
      .severity,
    'warning',
  );
  only(ny('DTSTART;VALUE=DATE:20200106', 'DTEND;VALUE=DATE:20200106'), 'end-before-start');
  only(ny(`DTSTART${NY}20200106T090000`, 'DURATION:-PT1H'), 'end-before-start');
  // A westward flight lands earlier by the clock but later in fact.
  const flight = run(
    calendar(
      ...newYork,
      ...vevent('DTSTART;TZID=Europe/Paris:20200106T100000', `DTEND${NY}20200106T093000`),
    ),
  );
  assert.deepEqual(rules(flight), ['tzid-no-vtimezone']);
  // On 1 November 2020, 01:45 means EDT, and 01:15 also means EDT: the event ends before it starts.
  only(ny(`DTSTART${NY}20201101T014500`, `DTEND${NY}20201101T011500`), 'end-before-start');
});

test('end-type', () => {
  only(ny(`DTSTART${NY}20200106T090000`, 'DTEND:20200106T100000'), 'end-type');
  only(ny('DTSTART;VALUE=DATE:20200106', `DTEND${NY}20200107T100000`), 'end-type');
  assert.deepEqual(ny(`DTSTART${NY}20200106T090000`, 'DTEND:20200106T150000Z').findings, []);
});

const change = (id: string, ...body: string[]) => vevent(`RECURRENCE-ID${id}`, ...body);

test('RECURRENCE-ID replaces one occurrence', () => {
  const series = vevent(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY;COUNT=3');
  const a = run(
    calendar(
      ...newYork,
      ...change(`${NY}20200120T090000`, `DTSTART${NY}20200120T150000`, 'STATUS:CANCELLED'),
      ...series,
      ...change(`${NY}20200113T090000`, `DTSTART${NY}20200114T110000`),
    ),
  );
  assert.deepEqual(a.findings, []);
  assert.equal(a.events.length, 1);
  assert.deepEqual(walls(a.events[0]!), [
    '2020-01-06 09:00',
    '2020-01-14 11:00',
    '2020-01-20 15:00',
  ]);
  assert.equal(a.events[0]!.occurrences[2]!.cancelled, true);

  const b = run(
    calendar(
      ...newYork,
      ...series,
      ...change(`${NY}20200113T110000`, `DTSTART${NY}20200113T110000`),
    ),
  );
  assert.match(only(b, 'recurrence-id-no-match').message, /starts at 09:00/);
  assert.equal(b.events[0]!.occurrences.length, 4);
});

test('a changed occurrence without its series is an event of its own', () => {
  const a = run(
    calendar(...newYork, ...change(`${NY}20200113T090000`, `DTSTART${NY}20200114T110000`)),
  );
  assert.deepEqual(a.findings, []);
  assert.deepEqual(walls(a.events[0]!), ['2020-01-14 11:00']);
});

test('RANGE=THISANDFUTURE is reported as not evaluated', () => {
  const a = run(
    calendar(
      ...newYork,
      ...vevent(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=WEEKLY;COUNT=3'),
      ...change(`;RANGE=THISANDFUTURE${NY}20200113T090000`, `DTSTART${NY}20200113T110000`),
    ),
  );
  only(a, 'not-evaluated');
});

test('duplicate-uid', () => {
  const one = vevent(`DTSTART${NY}20200106T090000`);
  const two = vevent(`DTSTART${NY}20200107T090000`);
  assert.equal(only(run(calendar(...newYork, ...one, ...two)), 'duplicate-uid').severity, 'error');
  const revised = vevent(`DTSTART${NY}20200107T090000`, 'SEQUENCE:2');
  const a = run(calendar(...newYork, ...one, ...revised));
  assert.equal(only(a, 'duplicate-uid').severity, 'warning');
  const twice = change(`${NY}20200106T090000`, `DTSTART${NY}20200106T100000`);
  assert.match(
    only(run(calendar(...newYork, ...one, ...twice, ...twice)), 'duplicate-uid').message,
    /UID and RECURRENCE-ID/,
  );
});

test('rules that cannot be expanded are never silent', () => {
  only(ny(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=DAILY;BYDAY=1MO'), 'invalid-rrule');
  only(ny(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=HOURLY'), 'not-evaluated');
  only(
    ny(`DTSTART${NY}20200106T090000`, 'RRULE:FREQ=DAILY;COUNT=2', 'RRULE:FREQ=WEEKLY;COUNT=2'),
    'multiple-rrule',
  );
});

test('a hostile file stops at the work limit with a finding', () => {
  const heavy = Array.from({ length: 600 }, (_, i) =>
    vevent(
      `DTSTART${NY}20200101T000000`,
      'RRULE:FREQ=DAILY;BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12',
    ).map((l) => l.replace('UID:1', `UID:${i}`)),
  ).flat();
  const started = performance.now();
  const a = run(calendar(...newYork, ...heavy));
  assert.ok(find(a, 'not-evaluated').some((f) => /work limit/.test(f.message)));
  assert.ok(performance.now() - started < 30_000);
});

test('many changed occurrences without their series do not take quadratic time', () => {
  const lines = Array.from({ length: 20_000 }, () =>
    change(`${NY}20200106T090000`, `DTSTART${NY}20200106T090000`),
  ).flat();
  const started = performance.now();
  run(calendar().slice(0, 3).concat(newYork, lines, 'END:VCALENDAR'));
  assert.ok(performance.now() - started < 10_000);
});

test('findings name the zone of the occurrence, not that of the series', () => {
  const berlin = newYork.map((l) =>
    l
      .replace('America/New_York', 'Europe/Berlin')
      .replace('20071104T020000', '20071028T030000')
      .replace('20070311T020000', '20070325T020000')
      .replace('BYMONTH=11;BYDAY=1SU', 'BYMONTH=10;BYDAY=-1SU')
      .replace('BYMONTH=3;BYDAY=2SU', 'BYMONTH=3;BYDAY=-1SU')
      .replace('-0400', '+0200')
      .replace('-0500', '+0100'),
  );
  const moved = change(';TZID=Europe/Berlin:20200309T090000', `DTSTART${NY}20200310T090000`);
  const lines = calendar(
    ...berlin,
    ...oldNewYork,
    ...vevent('DTSTART;TZID=Europe/Berlin:20200302T090000', 'RRULE:FREQ=WEEKLY;COUNT=4'),
    ...moved,
  );
  const a = run(lines);
  assert.deepEqual(rules(a), ['vtimezone-drift']);
  const { message, line } = a.findings[0]!;
  const oldZone = lines.lastIndexOf('BEGIN:VTIMEZONE') + 1;
  assert.match(message, new RegExp(`^1 of 4 occurrences: the VTIMEZONE on line ${oldZone} `));
  assert.equal(lines[line - 1], `DTSTART${NY}20200310T090000`);
});

test('a skipped hour in a changed occurrence of a UTC series names its zone', () => {
  const a = run(
    calendar(
      ...newYork,
      ...vevent('DTSTART:20200301T140000Z', 'RRULE:FREQ=WEEKLY;COUNT=2'),
      ...change(':20200308T140000Z', `DTSTART${NY}20200308T023000`),
    ),
  );
  assert.match(
    only(a, 'time-in-gap').message,
    /1 of 2 .* does not exist in America\/New_York, .* as 2020-03-08 03:30\.$/,
  );
});

test('a series that COUNT ends just before the horizon is complete', () => {
  const event = (n: number) =>
    ny(`DTSTART${NY}20200106T090000`, `RRULE:FREQ=YEARLY;COUNT=${n}`).events[0]!;
  assert.equal(event(5).occurrences.length, 5);
  assert.equal(event(5).complete, true);
  assert.equal(event(6).occurrences.length, 5);
  assert.equal(event(6).complete, false);
});
