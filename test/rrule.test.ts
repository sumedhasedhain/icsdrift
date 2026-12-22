import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Budget, instances, LimitError, parseRule } from '../src/rrule.ts';
import { formatWall, parseDateValue, wallOf } from '../src/time.ts';

function expand(start: string, text: string, end: string): string[] {
  const { rule, errors, unsupported } = parseRule(text);
  assert.deepEqual(errors, [], text);
  assert.ok(rule, `${text}: ${unsupported}`);
  const found: string[] = [];
  for (const wall of instances(
    rule,
    parseDateValue(start)!,
    parseDateValue(end)!.wall,
    new Budget(1e6),
  )) {
    if (found.length === rule.count) break;
    found.push(formatWall(wall));
  }
  return found;
}

test('agrees with python-dateutil on 600 random rules', () => {
  const { cases } = JSON.parse(
    readFileSync(new URL('fixtures/dateutil.json', import.meta.url), 'utf8'),
  ) as { cases: [string, string, string, string[]][] };
  assert.equal(cases.length, 600);
  for (const [start, rule, end, expected] of cases)
    assert.deepEqual(
      expand(start, rule, end).filter((w) => w < formatWall(parseDateValue(end)!.wall)),
      expected.map((e) => formatWall(parseDateValue(e)!.wall)),
      `${start} ${rule}`,
    );
});

test('week numbers cross the new year and default to the weekday of DTSTART', () => {
  // ISO 8601: week 1 of 2025 begins on Monday 30 December 2024, and 2020 has 53 weeks.
  assert.deepEqual(expand('20240101', 'FREQ=YEARLY;BYWEEKNO=1', '20260101'), [
    '2024-01-01 00:00',
    '2024-12-30 00:00',
    '2025-12-29 00:00',
  ]);
  assert.deepEqual(expand('20200101', 'FREQ=YEARLY;BYWEEKNO=53;BYDAY=FR', '20260101'), [
    '2021-01-01 00:00',
  ]);
});

test('BYHOUR is ignored for a DATE', () => {
  assert.deepEqual(expand('20260101', 'FREQ=DAILY;BYHOUR=9,10;COUNT=2', '20270101'), [
    '2026-01-01 00:00',
    '2026-01-02 00:00',
  ]);
});

test('a rule that never matches ends at the window or the work limit', () => {
  const never = 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30';
  assert.deepEqual(expand('20260101', never, '21260101'), []);
  const { rule } = parseRule('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30');
  assert.throws(
    () => [...instances(rule!, parseDateValue('20260101')!, wallOf(9999, 1, 1), new Budget(1000))],
    LimitError,
  );
});

test('invalid rules say why', () => {
  const invalid: [string, RegExp][] = [
    ['COUNT=3', /FREQ is missing/],
    ['FREQ=DAILY;COUNT=3;UNTIL=20260101', /must not be used together/],
    ['FREQ=DAILY;COUNT=0', /COUNT must be a positive/],
    ['FREQ=DAILY;INTERVAL=-1', /INTERVAL must be a positive/],
    ['FREQ=DAILY;FREQ=WEEKLY', /more than once/],
    ['FREQ=FORTNIGHTLY', /not a frequency/],
    ['FREQ=WEEKLY;BYDAY=1MO', /must not have a number/],
    ['FREQ=WEEKLY;BYMONTHDAY=1', /not allowed with WEEKLY/],
    ['FREQ=MONTHLY;BYWEEKNO=2', /only allowed with YEARLY/],
    ['FREQ=MONTHLY;BYYEARDAY=2', /not allowed with MONTHLY/],
    ['FREQ=YEARLY;BYWEEKNO=2;BYDAY=1MO', /together with BYWEEKNO/],
    ['FREQ=MONTHLY;BYMONTHDAY=32', /outside 1 to 31/],
    ['FREQ=MONTHLY;BYMONTHDAY=0', /outside 1 to 31/],
    ['FREQ=MONTHLY;BYSETPOS=1', /needs another BY part/],
    ['FREQ=DAILY;UNTIL=soon', /not a date/],
    ['FREQ=DAILY;BYDAY=MONDAY', /not a list of weekdays/],
    ['FREQ=DAILY;', /not a NAME=VALUE part/],
    ['FREQ=DAILY;BYEASTER=1', /not a recurrence rule part/],
  ];
  for (const [text, reason] of invalid) {
    const parsed = parseRule(text);
    assert.equal(parsed.rule, undefined, text);
    assert.match(parsed.errors.join('; '), reason, text);
  }
});

test('valid rules outside the supported set are refused, not guessed', () => {
  for (const text of [
    'FREQ=HOURLY;INTERVAL=3',
    'FREQ=MINUTELY',
    'FREQ=SECONDLY',
    'RSCALE=CHINESE;FREQ=YEARLY',
  ]) {
    const parsed = parseRule(text);
    assert.equal(parsed.rule, undefined);
    assert.deepEqual(parsed.errors, []);
    assert.match(parsed.unsupported!, /not supported/);
  }
});
