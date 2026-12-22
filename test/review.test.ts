/** Regressions found by an independent review: unbounded work, and findings that were not true. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, MAX_BYTES } from '../src/analyze.ts';
import { formatIso, WEEKDAYS } from '../src/time.ts';
import { calendar, newYork, oldNewYork, options, rules, run, vevent, walls } from './helpers.ts';

const NY = ';TZID=America/New_York:';
const asOf = { asOf: Date.UTC(2026, 0, 1) };
const ny = (...body: string[]) => run(calendar(...newYork, ...vevent(...body)), asOf);
const repeat = (n: number, text: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => text(i)).join('\n');

// The limits are generous, because CI machines are slow. Without the fixes these ran for minutes.
const bounded = (name: string, lines: () => string[]) =>
  test(`bounded work: ${name}`, { timeout: 120_000 }, () => {
    const bytes = new TextEncoder().encode(lines().join('\n'));
    assert.ok(bytes.length < MAX_BYTES, `${bytes.length} bytes are not read at all`);
    const started = performance.now();
    const { findings } = analyze(bytes, { ...options, ...asOf });
    const seconds = (performance.now() - started) / 1000;
    assert.ok(findings.length > 0);
    assert.ok(seconds < 60, `${seconds} s`);
  });

const everyMinute = `BYHOUR=${Array.from({ length: 24 }, (_, i) => i).join()};BYMINUTE=${Array.from({ length: 60 }, (_, i) => i).join()}`;
const both = (max: number) => Array.from({ length: max }, (_, i) => `${i + 1},-${i + 1}`).join();
const allDays = Array.from({ length: 53 }, (_, i) =>
  WEEKDAYS.map((d) => `${i + 1}${d},-${i + 1}${d}`).join(),
).join();
const yearly = (n: number, rule: string) => () => [
  ...calendar().slice(0, 3),
  repeat(n, (i) =>
    vevent('DTSTART:20260101T000000Z', `RRULE:FREQ=YEARLY;${rule}`, 'EXDATE:99980101T000000Z')
      .join('\n')
      .replace('UID:1', `UID:${i}`),
  ),
  'END:VCALENDAR',
];

bounded(
  'long BYSETPOS lists on many times',
  yearly(500, `BYDAY=MO,TU;${everyMinute};BYSETPOS=${both(366)}`),
);
bounded(
  'long lists of days',
  yearly(500, `BYDAY=${allDays};BYYEARDAY=${both(366)};BYMONTH=2;BYMONTHDAY=31`),
);
bounded('one weekday repeated', yearly(1, `BYDAY=${Array(1_500_000).fill('MO').join()}`));

bounded('many END lines without a BEGIN inside deep nesting', () => [
  repeat(320_000, () => 'BEGIN:A'),
  repeat(300_000, () => 'END:B'),
]);

bounded('many calendar properties and many events', () => [
  ...calendar().slice(0, 3),
  repeat(800_000, () => 'X:'),
  repeat(90_000, () => 'BEGIN:VEVENT\nEND:VEVENT'),
  'END:VCALENDAR',
]);

bounded('many time zones and many occurrences', () => [
  ...calendar().slice(0, 3),
  repeat(30_000, (i) =>
    [
      'BEGIN:VTIMEZONE',
      `TZID:Z${i}`,
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0000',
      'TZOFFSETTO:+0000',
      'END:STANDARD',
      'END:VTIMEZONE',
    ].join('\n'),
  ),
  repeat(55, (i) =>
    vevent(
      `DTSTART;TZID=Z${i}:20260101T000000`,
      `RRULE:FREQ=DAILY;BYHOUR=${Array.from({ length: 24 }, (_, h) => h).join()};COUNT=10000`,
    )
      .join('\n')
      .replace('UID:1', `UID:${i}`),
  ),
  'END:VCALENDAR',
]);

test('the work limit is one error that says what to do', () => {
  const lines = [
    ...calendar().slice(0, 3),
    ...newYork,
    repeat(700, (i) =>
      vevent(`DTSTART${NY}20260105T090000`, 'RRULE:FREQ=DAILY;COUNT=1000')
        .join('\n')
        .replace('UID:1', `UID:${i}`),
    ),
    'END:VCALENDAR',
  ];
  const found = run(lines, asOf).findings.filter((f) => f.rule === 'not-evaluated');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.severity, 'error');
  assert.match(found[0]!.message, /--years.*--max-occurrences/);
  assert.deepEqual(
    rules(run(lines, { ...asOf, maxOccurrences: 1000, years: 1 })).includes('not-evaluated'),
    false,
  );
});

test('until-drops-last-day compares dates in the zone of the event', () => {
  const daily = (start: string, until: string, by = 'FREQ=DAILY') =>
    ny(`DTSTART${NY}${start}`, `RRULE:${by};UNTIL=${until}`);
  // 23:59:59 on 30 March in New York is a usual way to write "until 30 March".
  assert.deepEqual(rules(daily('20260302T090000', '20260331T035959Z')), []);
  assert.deepEqual(rules(daily('20260303T090000', '20260331T035959Z', 'FREQ=WEEKLY;BYDAY=TU')), []);
  // Midnight UTC with an evening event: UNTIL is exactly the last occurrence.
  assert.deepEqual(rules(daily('20260105T190000', '20260120T000000Z')), []);
  // 19:00 on the 19th in New York; whoever wrote the date meant the 20th.
  const midnight = daily('20260105T090000', '20260120T000000Z');
  assert.deepEqual(rules(midnight), ['until-drops-last-day']);
  assert.match(midnight.findings[0]!.message, /is 2026-01-19 19:00 in the zone of the event/);
  // Midnight on 30 June in Sydney loses the occurrence of 30 June.
  const sydney = run(
    calendar(
      ...vevent(
        'DTSTART;TZID=Australia/Sydney:20260601T090000',
        'RRULE:FREQ=DAILY;UNTIL=20260629T140000Z',
      ),
    ),
    asOf,
  );
  assert.deepEqual(rules(sydney), ['tzid-no-vtimezone', 'until-drops-last-day']);
  assert.match(sydney.findings[1]!.message, /2026-06-30 09:00/);
});

test('short-month-skip only when this series skips a date', () => {
  const skip = (start: string, rule: string) =>
    ny(`DTSTART${NY}${start}T090000`, `RRULE:${rule}`).findings.find(
      (f) => f.rule === 'short-month-skip',
    )?.message;
  assert.equal(skip('20260731', 'FREQ=MONTHLY;COUNT=2'), undefined);
  assert.equal(skip('20260330', 'FREQ=MONTHLY;COUNT=6'), undefined);
  assert.equal(skip('20280229', 'FREQ=YEARLY;INTERVAL=4;COUNT=5'), undefined);
  assert.equal(skip('20260731', 'FREQ=MONTHLY;UNTIL=20260831T130000Z'), undefined);
  assert.match(skip('20260731', 'FREQ=MONTHLY;COUNT=3')!, /Day 31 .* 2026-09, /);
  assert.match(skip('20260330', 'FREQ=MONTHLY;COUNT=12')!, /Day 30 .* 2027-02, /);
  assert.match(skip('20280229', 'FREQ=YEARLY;COUNT=2')!, /2029-02, 2030-02, 2031-02, /);
  assert.match(skip('20260131', 'FREQ=YEARLY;BYMONTH=1,4;BYMONTHDAY=31;COUNT=2')!, /2026-04, /);
});

test('utc-recurrence only when the local time really changes', () => {
  const utc = (start: string, rule: string) => ny(`DTSTART${start}`, `RRULE:${rule}`);
  assert.deepEqual(rules(utc(':20260105T150000Z', 'FREQ=DAILY;COUNT=3')), []);
  assert.deepEqual(rules(utc(':20260105T150000Z', 'FREQ=YEARLY;COUNT=5')), []);
  const weekly = utc(':20260105T150000Z', 'FREQ=WEEKLY;COUNT=20');
  assert.deepEqual(rules(weekly), ['utc-recurrence']);
  assert.match(
    weekly.findings[0]!.message,
    /In New York that is 10:00 on 2026-01-05 but 11:00 on 2026-03-09/,
  );
  // UTC by another name, and an abbreviation without DST.
  for (const zone of ['UTC', 'Etc/UTC', 'EST']) {
    const a = utc(`;TZID=${zone}:20260105T150000`, 'FREQ=WEEKLY;COUNT=20');
    assert.deepEqual(rules(a), ['tzid-no-vtimezone', 'utc-recurrence'], zone);
  }
  assert.deepEqual(rules(utc(';TZID=UTC:20260105T150000', 'FREQ=DAILY;COUNT=3')), [
    'tzid-no-vtimezone',
  ]);
});

test('drift at the end alone is reported', () => {
  const old = (...body: string[]) => run(calendar(...oldNewYork, ...vevent(...body)), asOf);
  const once = old(`DTSTART${NY}20260307T220000`, `DTEND${NY}20260308T060000`);
  assert.deepEqual(rules(once), ['vtimezone-drift']);
  assert.match(
    once.findings[0]!.message,
    /^The event: .* the end .*2026-03-08T11:00:00Z.*2026-03-08T10:00:00Z.* 1 h earlier/,
  );
  assert.equal(once.findings[0]!.line, 23);
  // The same with a nominal length, in an occurrence other than the first.
  const series = old(`DTSTART${NY}20260228T220000`, 'DURATION:P1D', 'RRULE:FREQ=WEEKLY;COUNT=2');
  assert.deepEqual(rules(series), ['vtimezone-drift']);
  assert.match(series.findings[0]!.message, /^1 of 2 occurrences: .* the end /);
  const [, second] = series.events[0]!.occurrences;
  assert.equal(formatIso(second!.endUtc!), '2026-03-09T03:00:00Z');
  assert.equal(formatIso(second!.ianaEndUtc!), '2026-03-09T02:00:00Z');
  // When start and end move together, one finding is enough.
  assert.deepEqual(rules(old(`DTSTART${NY}20260310T090000`, `DTEND${NY}20260310T100000`)), [
    'vtimezone-drift',
  ]);
  // DTEND in a zone of its own, with an outdated definition.
  const flight = run(
    calendar(...oldNewYork, ...vevent('DTSTART:20260310T090000Z', `DTEND${NY}20260310T120000`)),
    asOf,
  );
  assert.deepEqual(rules(flight), ['vtimezone-drift']);
});

test('the end of an event is checked for repeated hours as well', () => {
  const a = ny(`DTSTART${NY}20261031T220000`, `DTEND${NY}20261101T013000`);
  assert.deepEqual(rules(a), ['time-ambiguous']);
});

test('an EXDATE on the first occurrence past the limit is undetermined', () => {
  const at = (exdate: string, change: string[] = []) =>
    run(
      calendar(
        ...newYork,
        ...vevent(`DTSTART${NY}20260105T090000`, 'RRULE:FREQ=DAILY;COUNT=9', exdate),
        ...change,
      ),
      { ...asOf, maxOccurrences: 3 },
    );
  for (const exdate of [`EXDATE${NY}20260108T090000`, 'EXDATE:20260108T140000Z'])
    assert.deepEqual([...new Set(rules(at(exdate)))], ['not-evaluated'], exdate);
  const changed = vevent(`RECURRENCE-ID${NY}20260108T090000`, `DTSTART${NY}20260108T100000`);
  assert.deepEqual([...new Set(rules(at('X-A:1', changed)))], ['not-evaluated']);
  assert.ok(rules(at(`EXDATE${NY}20260106T100000`)).includes('exdate-no-match'));
});

test('week numbers follow the week year of DTSTART', () => {
  // 1 January 2021 is the Friday of week 53 of 2020.
  const a = ny('DTSTART;VALUE=DATE:20210101', 'RRULE:FREQ=YEARLY;BYWEEKNO=53;BYDAY=FR;COUNT=3');
  assert.deepEqual(
    a.findings.filter((f) => f.rule === 'dtstart-not-in-rule'),
    [],
  );
  // Every second week year from 2020: 2022, 2024. Without a week 53 there, use week 1.
  const b = ny(
    'DTSTART;VALUE=DATE:20241230',
    'RRULE:FREQ=YEARLY;INTERVAL=2;BYWEEKNO=1;BYDAY=MO;COUNT=3',
  );
  assert.deepEqual(rules(b), []);
  assert.deepEqual(walls(b.events[0]!), [
    '2024-12-30 00:00',
    '2027-01-04 00:00',
    '2029-01-01 00:00',
  ]);
});

test('UNTIL long before DTSTART is one finding', () => {
  assert.deepEqual(
    rules(ny(`DTSTART${NY}20260106T090000`, 'RRULE:FREQ=WEEKLY;UNTIL=20250101T000000Z')),
    ['until-before-start'],
  );
});
