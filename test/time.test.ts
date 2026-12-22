import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  formatIso,
  formatOffset,
  formatSpan,
  formatWall,
  HOUR,
  ianaZone,
  MINUTE,
  parseDateValue,
  parseDuration,
  parseOffset,
  resolveLocal,
} from '../src/time.ts';

const at = (zone: string, value: string) => {
  const r = resolveLocal(parseDateValue(value)!.wall, ianaZone(zone)!);
  return `${formatIso(r.utc)} ${r.kind}`;
};

test('RFC 5545 3.3.5: a repeated time means the first one, a skipped time uses the offset before', () => {
  assert.equal(at('America/New_York', '20071104T013000'), '2007-11-04T05:30:00Z overlap');
  assert.equal(at('America/New_York', '20070311T023000'), '2007-03-11T07:30:00Z gap');
});

test('gap and overlap edges are half-open', () => {
  assert.equal(at('America/New_York', '20070311T015959'), '2007-03-11T06:59:59Z ok');
  assert.equal(at('America/New_York', '20070311T020000'), '2007-03-11T07:00:00Z gap');
  assert.equal(at('America/New_York', '20070311T030000'), '2007-03-11T07:00:00Z ok');
  assert.equal(at('America/New_York', '20071104T005959'), '2007-11-04T04:59:59Z ok');
  assert.equal(at('America/New_York', '20071104T010000'), '2007-11-04T05:00:00Z overlap');
  assert.equal(at('America/New_York', '20071104T020000'), '2007-11-04T07:00:00Z ok');
});

test('unusual transitions', () => {
  // Lord Howe Island moves its clocks by 30 minutes.
  assert.equal(at('Australia/Lord_Howe', '20241006T021500'), '2024-10-05T15:45:00Z gap');
  assert.equal(at('Australia/Lord_Howe', '20240407T014500'), '2024-04-06T14:45:00Z overlap');
  // Samoa skipped 30 December 2011 entirely (UTC-10 to UTC+14).
  assert.equal(at('Pacific/Apia', '20111230T120000'), '2011-12-30T22:00:00Z gap');
  assert.equal(at('Pacific/Apia', '20111229T120000'), '2011-12-29T22:00:00Z ok');
  assert.equal(at('Pacific/Apia', '20111231T000000'), '2011-12-30T10:00:00Z ok');
  // Dublin's winter time is modelled as negative DST; only the offset matters here.
  assert.equal(at('Europe/Dublin', '20240115T090000'), '2024-01-15T09:00:00Z ok');
  assert.equal(at('Asia/Kathmandu', '20240115T090000'), '2024-01-15T03:15:00Z ok');
});

test('agrees with Python zoneinfo on readings near transitions', () => {
  const cases = JSON.parse(
    readFileSync(new URL('fixtures/zoneinfo.json', import.meta.url), 'utf8'),
  ) as { cases: [string, string, string, string][] };
  assert.ok(cases.cases.length >= 1000);
  for (const [zone, wall, utc, kind] of cases.cases)
    assert.equal(at(zone, wall), `${utc} ${kind}`, `${zone} ${wall}`);
});

test('only IANA names are zones', () => {
  for (const name of ['America/New_York', 'UTC', 'EST5EDT', 'Etc/GMT+1', 'EST'])
    assert.ok(ianaZone(name), name);
  // Intl accepts IST, PST and +05:00. IANA does not list them, and IST is ambiguous.
  for (const name of ['IST', 'PST', '+05:00', 'Eastern Standard Time', '', 'x'.repeat(500)])
    assert.equal(ianaZone(name), undefined, name);
});

test('date values', () => {
  assert.equal(formatWall(parseDateValue('19980118T230000')!.wall), '1998-01-18 23:00');
  assert.equal(formatWall(parseDateValue('19970630T235960Z')!.wall), '1997-06-30 23:59:59');
  assert.equal(formatWall(parseDateValue('00500101')!.wall), '0050-01-01 00:00');
  assert.equal(parseDateValue('20260101')!.isDate, true);
  for (const bad of ['20260230', '20261301', '20260101T240000', '19980119T230000-0800', '00000101'])
    assert.equal(parseDateValue(bad), undefined, bad);
});

test('offsets and durations', () => {
  assert.equal(parseOffset('-0500'), -5 * HOUR);
  assert.equal(parseOffset('+134500'), 13 * HOUR + 45 * MINUTE);
  for (const bad of ['-0000', '0500', '+05:00', '+2500', '+0560'])
    assert.equal(parseOffset(bad), undefined, bad);
  assert.equal(formatOffset(-(4 * HOUR + 30 * MINUTE)), '-04:30');
  // The two examples in RFC 5545 3.3.6.
  assert.deepEqual(parseDuration('P15DT5H0M20S'), { days: 15, exact: 5 * HOUR + 20_000 });
  assert.deepEqual(parseDuration('P7W'), { days: 49, exact: 0 });
  assert.deepEqual(parseDuration('-PT15M'), { days: 0, exact: -15 * MINUTE });
  for (const bad of ['P', 'PT', 'P1DT', '1D', 'P1Y', 'P1W2D'])
    assert.equal(parseDuration(bad), undefined, bad);
  assert.equal(formatSpan(-90 * MINUTE), '1 h 30 min');
});
