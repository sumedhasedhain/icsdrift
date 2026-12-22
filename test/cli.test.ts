import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { RULES } from '../src/rules.ts';
import { calendar, encode, newYork, vevent } from './helpers.ts';

const dir = mkdtempSync(join(tmpdir(), 'icsdrift-'));
after(() => rmSync(dir, { recursive: true }));

const sample = 'public/sample.ics';
const cli = (args: string[], input?: string | Uint8Array) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['src/cli.ts', ...args], {
    encoding: 'utf8',
    ...(input !== undefined && { input }),
  });
  return { status, stdout, stderr };
};
const save = (name: string, lines: string[]) => {
  const path = join(dir, name);
  writeFileSync(path, encode(lines));
  return path;
};
const clean = save(
  'clean.ics',
  calendar(...newYork, ...vevent('DTSTART;TZID=America/New_York:20200106T090000')),
);
const warns = save('warns.ics', calendar(...vevent('DTSTART:20200106T090000')));

test('check: exit codes follow --fail-on', () => {
  assert.equal(cli(['check', clean]).status, 0);
  assert.equal(cli(['check', warns]).status, 0);
  assert.equal(cli(['check', warns, '--fail-on', 'warning']).status, 1);
  assert.equal(cli(['check', sample]).status, 1);
  assert.equal(cli(['check', sample, '--fail-on', 'never']).status, 0);
});

test('check: text output names the position, the counts and the tzdata version', () => {
  const { stdout } = cli(['check', clean, sample]);
  assert.match(stdout, /42:31 +error +vtimezone-drift/);
  assert.match(stdout, /2 files, 8 events: 2 errors, 4 warnings, 0 info/);
  assert.match(stdout, new RegExp(`IANA tzdata ${process.versions.tz}`));
});

test('check: JSON output', () => {
  const report = JSON.parse(
    cli(['check', sample, '--format', 'json', '--as-of', '2026-01-01']).stdout,
  );
  assert.equal(report.tzdata, process.versions.tz);
  assert.equal(report.asOf, '2026-01-01');
  assert.deepEqual(report.summary, { error: 2, warning: 4, info: 0 });
  assert.deepEqual(Object.keys(report.files[0].findings[0]).sort(), [
    'column',
    'line',
    'message',
    'rule',
    'severity',
  ]);
});

test('check: SARIF output refers to declared rules and relative files', () => {
  const log = JSON.parse(cli(['check', sample, warns, '--format', 'sarif']).stdout);
  assert.equal(log.version, '2.1.0');
  const [run] = log.runs;
  assert.equal(run.tool.driver.rules.length, Object.keys(RULES).length);
  assert.equal(run.results.length, 7);
  for (const result of run.results)
    assert.equal(run.tool.driver.rules[result.ruleIndex].id, result.ruleId);
  const uris = run.results.map(
    (r: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }) =>
      r.locations[0]!.physicalLocation.artifactLocation.uri,
  );
  assert.equal(uris[0], 'public/sample.ics');
  assert.match(uris.at(-1), /^file:\/\/\//);
});

test('check: standard input, including an empty one', () => {
  assert.match(
    cli(['check', '-'], encode(calendar(...vevent('DTSTART:20200106T140000Z')))).stdout,
    /1 event: 0 errors/,
  );
  const empty = cli(['check', '-'], '');
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /The file is empty/);
});

test('control characters from a file do not reach the terminal', () => {
  const path = save(
    'escape.ics',
    calendar(
      ...vevent('DTSTART:20200106T140000Z', 'SUMMARY:a\x1b[31mred\u202e'),
      '\x1b]0;title\x07',
    ),
  );
  for (const command of ['check', 'expand']) {
    const { stdout } = cli([command, path]);
    // eslint-disable-next-line no-control-regex -- the point of the test
    assert.doesNotMatch(stdout, /[\x00-\x09\x0b-\x1f\u202e]/);
    assert.match(stdout, /\\u001b/);
  }
});

test('expand: zones, range and the IANA reading', () => {
  const { stdout, status } = cli([
    'expand',
    sample,
    '--tz',
    'Europe/London',
    '--from',
    '2026-03-10',
    '--count',
    '1',
  ]);
  assert.equal(status, 0);
  assert.match(
    stdout,
    /Tue 2026-03-10 14:00 - 14:45 \+00:00 {3}IANA: 2026-03-10 13:00 \+00:00 \(1 h earlier\)/,
  );
  const { files, shownIn } = JSON.parse(
    cli(['expand', sample, '--tz', 'Asia/Kathmandu', '--format', 'json', '--count', '2']).stdout,
  );
  assert.equal(shownIn, 'Asia/Kathmandu');
  assert.equal(files[0].events[0].occurrences.length, 2);
  assert.equal(files[0].events[0].occurrences[0].local, '2026-02-03 19:45');
  assert.equal(files[0].events[0].more, true);
});

test('expand: without --tz, both readings carry their own offset', () => {
  assert.match(
    cli(['expand', sample, '--from', '2026-03-10', '--count', '1']).stdout,
    /2026-03-10 09:00 - 09:45 -05:00 {3}IANA: 2026-03-10 09:00 -04:00 \(1 h earlier\)/,
  );
});

test('explain: one rule, or all of them', () => {
  assert.match(cli(['explain', 'time-in-gap']).stdout, /Reference: RFC 5545 section 3\.3\.5.*4271/);
  assert.equal(cli(['explain']).stdout.trim().split('\n').length, Object.keys(RULES).length);
});

test('usage errors exit with 2 and say what to do', () => {
  const cases: [string[], RegExp][] = [
    [['check'], /needs at least one file/],
    [['check', join(dir, 'missing.ics')], /no such file/],
    [['check', dir], /is a directory/],
    [['check', sample, '--format', 'xml'], /must be one of: text, json, sarif/],
    [['expand', sample, '--format', 'sarif'], /must be one of: text, json\./],
    [['check', sample, '--tz', 'UTC'], /not an option of check/],
    [['expand', sample, '--tz', 'IST'], /not an IANA time zone/],
    [['expand', sample, '--from', '2026-02-30'], /must be a date/],
    [['check', sample, '--years', '51'], /from 1 to 50/],
    [['check', sample, '--bogus'], /bogus/],
    [['explain', 'constructor'], /Unknown rule/],
    [['lint', sample], /Unknown command/],
    [['serve', join(dir, 'missing.ics')], /no such file/],
    [['serve', '-'], /cannot use standard input/],
    [['check', '-', '-'], /only once/],
  ];
  for (const [args, message] of cases) {
    const { status, stderr } = cli(args);
    assert.equal(status, 2, args.join(' '));
    assert.match(stderr, message);
    assert.doesNotMatch(stderr, /\n +at /);
  }
  assert.equal(cli([]).status, 2);
  assert.match(cli(['--help']).stdout, /Exit codes/);
  assert.match(cli(['--version']).stdout, /^icsdrift 0\.1\.0 \(IANA tzdata/);
});
