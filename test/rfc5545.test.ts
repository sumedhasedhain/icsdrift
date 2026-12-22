/** The recurrence examples of RFC 5545 section 3.8.5.3, with the results printed there. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { formatOffset } from '../src/time.ts';
import { calendar, rules, run, vevent } from './helpers.ts';

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** "1997: Sep 2-4,9 Oct 1" to a list of dates. */
function dates(text: string): string[] {
  const out: string[] = [];
  let year = '';
  let month = '';
  for (const token of text.split(/\s+/)) {
    if (/^\d{4}:$/.test(token)) year = token.slice(0, 4);
    else if (MONTHS.includes(token)) month = String(MONTHS.indexOf(token) + 1).padStart(2, '0');
    else
      for (const part of token.split(',')) {
        const [from, to = from] = part.split('-').map(Number) as [number, number?];
        for (let d = from; d <= to!; d++)
          out.push(`${year}-${month}-${String(d).padStart(2, '0')}`);
      }
  }
  return out;
}

/** name, DTSTART date, rule, result; "..." means the series goes on. All start at 09:00 in New York. */
const examples: [string, string, string, string][] = [
  ['daily for 10 occurrences', '19970902', 'FREQ=DAILY;COUNT=10', '1997: Sep 2-11'],
  [
    'daily until December 24, 1997',
    '19970902',
    'FREQ=DAILY;UNTIL=19971224T000000Z',
    '1997: Sep 2-30 Oct 1-31 Nov 1-30 Dec 1-23',
  ],
  [
    'every other day',
    '19970902',
    'FREQ=DAILY;INTERVAL=2',
    '1997: Sep 2,4,6,8,10,12,14,16,18,20,22,24,26,28,30 Oct 2,4,6,8,10,12,14,16,18,20,22,24,26,28,30 Nov 1,3,5,7,9,11,13,15,17,19,21,23,25,27,29 Dec 1,3 ...',
  ],
  [
    'every 10 days, 5 occurrences',
    '19970902',
    'FREQ=DAILY;INTERVAL=10;COUNT=5',
    '1997: Sep 2,12,22 Oct 2,12',
  ],
  [
    'every day in January, for 3 years (yearly)',
    '19980101',
    'FREQ=YEARLY;UNTIL=20000131T140000Z;BYMONTH=1;BYDAY=SU,MO,TU,WE,TH,FR,SA',
    '1998: Jan 1-31 1999: Jan 1-31 2000: Jan 1-31',
  ],
  [
    'every day in January, for 3 years (daily)',
    '19980101',
    'FREQ=DAILY;UNTIL=20000131T140000Z;BYMONTH=1',
    '1998: Jan 1-31 1999: Jan 1-31 2000: Jan 1-31',
  ],
  [
    'weekly for 10 occurrences',
    '19970902',
    'FREQ=WEEKLY;COUNT=10',
    '1997: Sep 2,9,16,23,30 Oct 7,14,21,28 Nov 4',
  ],
  [
    'weekly until December 24, 1997',
    '19970902',
    'FREQ=WEEKLY;UNTIL=19971224T000000Z',
    '1997: Sep 2,9,16,23,30 Oct 7,14,21,28 Nov 4,11,18,25 Dec 2,9,16,23',
  ],
  [
    'every other week',
    '19970902',
    'FREQ=WEEKLY;INTERVAL=2;WKST=SU',
    '1997: Sep 2,16,30 Oct 14,28 Nov 11,25 Dec 9,23 1998: Jan 6,20 Feb 3,17 ...',
  ],
  [
    'Tuesday and Thursday for five weeks (UNTIL)',
    '19970902',
    'FREQ=WEEKLY;UNTIL=19971007T000000Z;WKST=SU;BYDAY=TU,TH',
    '1997: Sep 2,4,9,11,16,18,23,25,30 Oct 2',
  ],
  [
    'Tuesday and Thursday for five weeks (COUNT)',
    '19970902',
    'FREQ=WEEKLY;COUNT=10;WKST=SU;BYDAY=TU,TH',
    '1997: Sep 2,4,9,11,16,18,23,25,30 Oct 2',
  ],
  [
    'every other week on Monday, Wednesday and Friday',
    '19970901',
    'FREQ=WEEKLY;INTERVAL=2;UNTIL=19971224T000000Z;WKST=SU;BYDAY=MO,WE,FR',
    '1997: Sep 1,3,5,15,17,19,29 Oct 1,3,13,15,17,27,29,31 Nov 10,12,14,24,26,28 Dec 8,10,12,22',
  ],
  [
    'every other week on Tuesday and Thursday',
    '19970902',
    'FREQ=WEEKLY;INTERVAL=2;COUNT=8;WKST=SU;BYDAY=TU,TH',
    '1997: Sep 2,4,16,18,30 Oct 2,14,16',
  ],
  [
    'first Friday for 10 occurrences',
    '19970905',
    'FREQ=MONTHLY;COUNT=10;BYDAY=1FR',
    '1997: Sep 5 Oct 3 Nov 7 Dec 5 1998: Jan 2 Feb 6 Mar 6 Apr 3 May 1 Jun 5',
  ],
  [
    'first Friday until December 24, 1997',
    '19970905',
    'FREQ=MONTHLY;UNTIL=19971224T000000Z;BYDAY=1FR',
    '1997: Sep 5 Oct 3 Nov 7 Dec 5',
  ],
  [
    'first and last Sunday every other month',
    '19970907',
    'FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU',
    '1997: Sep 7,28 Nov 2,30 1998: Jan 4,25 Mar 1,29 May 3,31',
  ],
  [
    'second-to-last Monday for 6 months',
    '19970922',
    'FREQ=MONTHLY;COUNT=6;BYDAY=-2MO',
    '1997: Sep 22 Oct 20 Nov 17 Dec 22 1998: Jan 19 Feb 16',
  ],
  [
    'third-to-last day of the month',
    '19970928',
    'FREQ=MONTHLY;BYMONTHDAY=-3',
    '1997: Sep 28 Oct 29 Nov 28 Dec 29 1998: Jan 29 Feb 26 ...',
  ],
  [
    '2nd and 15th of the month',
    '19970902',
    'FREQ=MONTHLY;COUNT=10;BYMONTHDAY=2,15',
    '1997: Sep 2,15 Oct 2,15 Nov 2,15 Dec 2,15 1998: Jan 2,15',
  ],
  [
    'first and last day of the month',
    '19970930',
    'FREQ=MONTHLY;COUNT=10;BYMONTHDAY=1,-1',
    '1997: Sep 30 Oct 1,31 Nov 1,30 Dec 1,31 1998: Jan 1,31 Feb 1',
  ],
  [
    'every 18 months on the 10th to 15th',
    '19970910',
    'FREQ=MONTHLY;INTERVAL=18;COUNT=10;BYMONTHDAY=10,11,12,13,14,15',
    '1997: Sep 10-15 1999: Mar 10-13',
  ],
  [
    'every Tuesday, every other month',
    '19970902',
    'FREQ=MONTHLY;INTERVAL=2;BYDAY=TU',
    '1997: Sep 2,9,16,23,30 Nov 4,11,18,25 1998: Jan 6,13,20,27 Mar 3,10,17,24,31 ...',
  ],
  [
    'yearly in June and July',
    '19970610',
    'FREQ=YEARLY;COUNT=10;BYMONTH=6,7',
    '1997: Jun 10 Jul 10 1998: Jun 10 Jul 10 1999: Jun 10 Jul 10 2000: Jun 10 Jul 10 2001: Jun 10 Jul 10',
  ],
  [
    'every other year in January, February and March',
    '19970310',
    'FREQ=YEARLY;INTERVAL=2;COUNT=10;BYMONTH=1,2,3',
    '1997: Mar 10 1999: Jan 10 Feb 10 Mar 10 2001: Jan 10 Feb 10 Mar 10 2003: Jan 10 Feb 10 Mar 10',
  ],
  [
    'every third year on day 1, 100 and 200',
    '19970101',
    'FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200',
    '1997: Jan 1 Apr 10 Jul 19 2000: Jan 1 Apr 9 Jul 18 2003: Jan 1 Apr 10 Jul 19 2006: Jan 1',
  ],
  [
    'every 20th Monday of the year',
    '19970519',
    'FREQ=YEARLY;BYDAY=20MO',
    '1997: May 19 1998: May 18 1999: May 17 ...',
  ],
  [
    'Monday of week 20',
    '19970512',
    'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO',
    '1997: May 12 1998: May 11 1999: May 17 ...',
  ],
  [
    'every Thursday in March',
    '19970313',
    'FREQ=YEARLY;BYMONTH=3;BYDAY=TH',
    '1997: Mar 13,20,27 1998: Mar 5,12,19,26 1999: Mar 4,11,18,25 ...',
  ],
  [
    'every Thursday in June, July and August',
    '19970605',
    'FREQ=YEARLY;BYDAY=TH;BYMONTH=6,7,8',
    '1997: Jun 5,12,19,26 Jul 3,10,17,24,31 Aug 7,14,21,28 1998: Jun 4,11,18,25 Jul 2,9,16,23,30 Aug 6,13,20,27 1999: Jun 3,10,17,24 Jul 1,8,15,22,29 Aug 5,12,19,26 ...',
  ],
  [
    'first Saturday after the first Sunday',
    '19970913',
    'FREQ=MONTHLY;BYDAY=SA;BYMONTHDAY=7,8,9,10,11,12,13',
    '1997: Sep 13 Oct 11 Nov 8 Dec 13 1998: Jan 10 Feb 7 Mar 7 Apr 11 May 9 Jun 13 ...',
  ],
  [
    'U.S. presidential election day',
    '19961105',
    'FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8',
    '1996: Nov 5 2000: Nov 7 2004: Nov 2 ...',
  ],
  [
    'third Tuesday, Wednesday or Thursday',
    '19970904',
    'FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3',
    '1997: Sep 4 Oct 7 Nov 6',
  ],
  [
    'second-to-last weekday of the month',
    '19970929',
    'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2',
    '1997: Sep 29 Oct 30 Nov 27 Dec 30 1998: Jan 29 Feb 26 Mar 30 ...',
  ],
  [
    'every other week with WKST=MO',
    '19970805',
    'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO',
    '1997: Aug 5,10,19,24',
  ],
  [
    'every other week with WKST=SU',
    '19970805',
    'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU',
    '1997: Aug 5,17,19,31',
  ],
  [
    'an invalid date is ignored',
    '20070115',
    'FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5',
    '2007: Jan 15,30 Feb 15 Mar 15,30',
  ],
];

const expand = (start: string, rule: string, ...more: string[]) =>
  run(
    calendar(...vevent(`DTSTART;TZID=America/New_York:${start}T090000`, `RRULE:${rule}`, ...more)),
    { asOf: 0, years: 12 },
  );

for (const [name, start, rule, result] of examples)
  test(`RFC example: ${name}`, () => {
    const analysis = expand(start, rule);
    const event = analysis.events[0]!;
    const infinite = result.endsWith(' ...');
    const expected = dates(infinite ? result.slice(0, -4) : result).map((d) => `${d} 09:00`);
    const actual = event.occurrences.map((o) =>
      new Date(o.wall).toISOString().slice(0, 16).replace('T', ' '),
    );
    assert.deepEqual(infinite ? actual.slice(0, expected.length) : actual, expected);
    assert.equal(event.complete, !infinite);
    assert.ok(!rules(analysis).includes('dtstart-not-in-rule'));
  });

test('RFC example: every Friday the 13th, with DTSTART outside the rule and removed by EXDATE', () => {
  const analysis = expand(
    '19970902',
    'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13',
    'EXDATE;TZID=America/New_York:19970902T090000',
  );
  assert.deepEqual(
    analysis.events[0]!.occurrences.slice(0, 5).map((o) =>
      new Date(o.wall).toISOString().slice(0, 10),
    ),
    dates('1998: Feb 13 Mar 13 Nov 13 1999: Aug 13 2000: Oct 13'),
  );
  assert.ok(rules(analysis).includes('dtstart-not-in-rule'));
  assert.ok(!rules(analysis).includes('exdate-no-match'));
});

test('RFC example: every 20 minutes from 9:00 to 16:40 (daily form)', () => {
  const event = expand('19970902', 'FREQ=DAILY;BYHOUR=9,10,11,12,13,14,15,16;BYMINUTE=0,20,40')
    .events[0]!;
  const times = event.occurrences
    .slice(0, 48)
    .map((o) => new Date(o.wall).toISOString().slice(8, 16));
  const day = [9, 10, 11, 12, 13, 14, 15, 16].flatMap((h) =>
    ['00', '20', '40'].map((m) => `T${String(h).padStart(2, '0')}:${m}`),
  );
  assert.deepEqual(times, [...day.map((t) => `02${t}`), ...day.map((t) => `03${t}`)]);
});

test('RFC example: every other year, Sundays in January at 8:30 and 9:30 (section 3.3.10)', () => {
  const analysis = run(
    calendar(
      ...vevent(
        'DTSTART;TZID=America/New_York:19970105T083000',
        'RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYDAY=SU;BYHOUR=8,9;BYMINUTE=30',
      ),
    ),
    { asOf: 0, years: 3 },
  );
  assert.deepEqual(
    analysis.events[0]!.occurrences.map((o) => new Date(o.wall).toISOString().slice(0, 16)),
    dates('1997: Jan 5,12,19,26 1999: Jan 3,10,17,24,31').flatMap((d) => [
      `${d}T08:30`,
      `${d}T09:30`,
    ]),
  );
});

test('the offset changes where the RFC says it does (EDT to EST on 26 October 1997)', () => {
  const event = expand('19970902', 'FREQ=DAILY;UNTIL=19971224T000000Z').events[0]!;
  for (const o of event.occurrences)
    assert.equal(formatOffset(o.offset!), o.wall < Date.UTC(1997, 9, 26) ? '-04:00' : '-05:00');
});

test('the hourly and minutely RFC examples are refused with a finding, not expanded', () => {
  for (const rule of [
    'FREQ=HOURLY;INTERVAL=3;UNTIL=19970902T210000Z',
    'FREQ=MINUTELY;INTERVAL=15;COUNT=6',
    'FREQ=MINUTELY;INTERVAL=90;COUNT=4',
    'FREQ=MINUTELY;INTERVAL=20;BYHOUR=9,10,11,12,13,14,15,16',
  ]) {
    const analysis = expand('19970902', rule);
    assert.ok(rules(analysis).includes('not-evaluated'), rule);
    assert.equal(analysis.events[0]!.complete, false);
    assert.equal(analysis.events[0]!.occurrences.length, 1);
  }
});
