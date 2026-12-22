import assert from 'node:assert/strict';
import test from 'node:test';
import * as fc from 'fast-check';
import { analyze, MAX_BYTES } from '../src/analyze.ts';
import { first, parse, unescapeText } from '../src/parse.ts';
import type { Component } from '../src/parse.ts';
import { Budget } from '../src/rrule.ts';
import type { Finding, Report } from '../src/rules.ts';
import { calendar, encode, options, rules, run, vevent } from './helpers.ts';

function read(bytes: Uint8Array): { roots: Component[]; findings: Finding[] } {
  const findings: Finding[] = [];
  const report: Report = (rule, { line, column }, message) =>
    findings.push({ rule, severity: 'error', message, line, column });
  return { roots: parse(bytes, report, new Budget(1e9)), findings };
}

const latin1 = (text: string) => Buffer.from(text, 'latin1');

test('parameters: quoted values, lists and any case', () => {
  const { roots, findings } = read(
    encode([
      'begin:VEVENT',
      'Attendee;cn="Doe; Jane: X, Y";Member="a","b",c:mailto:x@example.com',
      'END:vevent',
    ]),
  );
  const property = roots[0]!.properties[0]!;
  assert.equal(property.name, 'ATTENDEE');
  assert.deepEqual(property.params.get('CN'), ['Doe; Jane: X, Y']);
  assert.deepEqual(property.params.get('MEMBER'), ['a', 'b', 'c']);
  assert.equal(property.value, 'mailto:x@example.com');
  assert.deepEqual(findings, []);
});

test('the folding example in RFC 5545 3.1', () => {
  const { roots } = read(
    encode([
      'BEGIN:VEVENT',
      'DESCRIPTION:This is a lo',
      ' ng description',
      '  that exists on a long line.',
      'END:VEVENT',
    ]),
  );
  assert.equal(
    roots[0]!.properties[0]!.value,
    'This is a long description that exists on a long line.',
  );
});

test('a fold inside a UTF-8 character is undone', () => {
  const bytes = Buffer.from('SUMMARY:Café', 'utf8');
  const folded = Buffer.concat([
    Buffer.from('BEGIN:VEVENT\r\n'),
    bytes.subarray(0, bytes.length - 1),
    Buffer.from('\r\n '),
    bytes.subarray(bytes.length - 1),
    Buffer.from('\r\nEND:VEVENT\r\n'),
  ]);
  const { roots, findings } = read(folded);
  assert.equal(roots[0]!.properties[0]!.value, 'Café');
  assert.deepEqual(findings, []);
});

test('positions refer to the physical file', () => {
  const { roots } = read(
    encode(['BEGIN:VEVENT', 'DTSTART;TZID=Europe', ' /Berlin:20200101T090000', 'END:VEVENT']),
  );
  const { line, column, valueAt } = roots[0]!.properties[0]!;
  assert.deepEqual({ line, column }, { line: 2, column: 1 });
  // The value begins after " /Berlin:" on line 3.
  assert.deepEqual(valueAt, { line: 3, column: 10 });
});

test('alarm properties stay in the alarm', () => {
  const a = run(
    calendar(
      ...vevent(
        'DTSTART:20200106T140000Z',
        'BEGIN:VALARM',
        'DURATION:nonsense',
        'SUMMARY:Alarm',
        'END:VALARM',
        'SUMMARY:Event',
      ),
    ),
  );
  assert.deepEqual(a.findings, []);
  assert.equal(a.events[0]!.summary, 'Event');
});

test('damaged structure is reported and the rest is still read', () => {
  const good = vevent('DTSTART:20200106T140000Z');
  const cases: [string[], RegExp][] = [
    [['X-A:1', ...calendar(...good)], /outside BEGIN:VCALENDAR/],
    [calendar(...good.slice(0, -1)), /BEGIN:VEVENT is not closed before END:VCALENDAR/],
    [calendar(...good).slice(0, -1), /no matching END:VCALENDAR/],
    [calendar(...good, 'END:VTODO'), /no matching BEGIN:VTODO/],
    [calendar(...good, 'and lunch'), /does not begin with a property name/],
    [calendar(...good, 'X-A;B:1'), /without NAME=VALUE/],
    [calendar(...good, 'X-A;B="1:1'), /not closed/],
    [calendar(...good, 'X-A;B=1'), /no ":"/],
  ];
  for (const [lines, message] of cases) {
    const a = run(lines);
    assert.match(a.findings.map((f) => f.message).join('\n'), message);
    assert.equal(a.events.length, 1, lines.join('\n'));
  }
  assert.match(analyze(new Uint8Array(), options).findings[0]!.message, /empty/);
  assert.deepEqual(rules(run(good)), ['structure']);
});

test('line-format reports each kind of deviation once', () => {
  const lines = calendar(...vevent('DTSTART:20200106T140000Z', `SUMMARY:${'x'.repeat(80)}`)).join(
    '\n',
  );
  const a = analyze(latin1(`${lines}\n\nX-A:\xff\x07`), options);
  const messages = a.findings.filter((f) => f.rule === 'line-format').map((f) => f.message);
  assert.equal(messages.length, 5);
  for (const part of ['CRLF', '75 octets', 'blank', 'control', 'UTF-8'])
    assert.ok(
      messages.some((m) => m.includes(part)),
      part,
    );
  // A byte order mark is accepted.
  assert.deepEqual(
    analyze(
      Buffer.concat([
        latin1('\xef\xbb\xbf'),
        encode(calendar(...vevent('DTSTART:20200106T140000Z'))),
      ]),
      options,
    ).findings,
    [],
  );
});

test('required, repeated and malformed properties', () => {
  const broken = (from: string, to: string) =>
    rules(
      run(
        calendar(...vevent('DTSTART:20200106T140000Z', 'SEQUENCE:1', 'SUMMARY:a')).flatMap((l) =>
          l.startsWith(from) ? (to ? to.split('|') : []) : [l],
        ),
      ),
    );
  assert.deepEqual(broken('UID', ''), ['missing-property']);
  assert.deepEqual(broken('DTSTAMP', ''), ['missing-property']);
  assert.deepEqual(broken('DTSTART', ''), ['missing-property']);
  assert.deepEqual(broken('VERSION', ''), ['missing-property']);
  assert.deepEqual(broken('SUMMARY', 'SUMMARY:a|SUMMARY:b'), ['duplicate-property']);
  assert.deepEqual(broken('SEQUENCE', 'SEQUENCE:one'), ['invalid-value']);
  assert.deepEqual(broken('DTSTAMP', 'DTSTAMP:20200101T000000'), ['invalid-value']);
  assert.deepEqual(broken('DTSTART', 'DTSTART:20200230T090000Z'), ['invalid-value']);
  assert.deepEqual(broken('DTSTART', 'DTSTART:20200106'), ['invalid-value']);
  assert.deepEqual(broken('DTSTART', 'DTSTART;VALUE=DATE:20200106T090000Z'), ['invalid-value']);
  assert.deepEqual(broken('SUMMARY', 'SUMMARY:C:\\temp'), ['text-escape']);
  assert.deepEqual(broken('SUMMARY', 'SUMMARY:a\\, b\\; c\\\\d\\n'), []);
  assert.equal(unescapeText('a\\, b\\\\n\\n'), 'a, b\\n\n');
});

test('input over the size limit is refused', () => {
  const a = analyze(new Uint8Array(MAX_BYTES + 1), options);
  assert.deepEqual(rules(a), ['not-evaluated']);
  assert.equal(a.findings[0]!.severity, 'error');
});

test('the number of findings is bounded and keeps the worst severity', () => {
  const a = run(calendar(...Array.from({ length: 3000 }, () => 'no property')));
  assert.equal(a.findings.length, 1001);
  assert.ok(
    a.findings.some(
      (f) => f.severity === 'error' && f.message === '2000 more findings are not listed.',
    ),
  );
});

test('property: any text value survives folding at any octets', () => {
  fc.assert(
    fc.property(
      fc.string({ unit: 'grapheme', maxLength: 60 }).filter((s) => !/\p{Cc}/u.test(s)),
      fc.array(fc.nat(200), { maxLength: 8 }),
      (value, cuts) => {
        const bytes = Buffer.from(`SUMMARY:${value}`);
        const at = [...new Set(cuts.map((c) => 1 + (c % bytes.length)))].sort((a, b) => a - b);
        const parts = [0, ...at].map((start, i) => bytes.subarray(start, at[i] ?? bytes.length));
        const folded = parts.flatMap((p, i) => (i === 0 ? [p] : [Buffer.from('\r\n '), p]));
        const { roots } = read(
          Buffer.concat([Buffer.from('BEGIN:X\r\n'), ...folded, Buffer.from('\r\nEND:X\r\n')]),
        );
        assert.equal(first(roots[0]!, 'SUMMARY')!.value, Buffer.from(value).toString());
      },
    ),
    { numRuns: 500 },
  );
});

const inRange = (bytes: Uint8Array) => {
  const lines = Buffer.from(bytes)
    .toString('latin1')
    .split(/\r\n|\n|\r/).length;
  for (const f of analyze(bytes, options).findings) {
    assert.ok(f.line >= 1 && f.line <= lines, `line ${f.line} of ${lines}`);
    assert.ok(f.column >= 1);
  }
};

test('fuzz: arbitrary bytes never throw, and positions stay inside the file', () => {
  fc.assert(fc.property(fc.uint8Array({ maxLength: 300 }), inRange), { numRuns: 1000 });
});

test('fuzz: damaged calendars never throw', () => {
  const lines = calendar(
    ...vevent(
      'DTSTART;TZID=America/New_York:20200106T090000',
      'DTEND;TZID=America/New_York:20200106T100000',
      'RRULE:FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=-1;UNTIL=20201228T140000Z',
      'EXDATE;TZID=America/New_York:20200309T090000',
      'RDATE;VALUE=PERIOD:20200120T140000Z/PT3H',
    ),
  );
  const source = Buffer.from(encode(lines));
  const token = fc.constantFrom(
    'BEGIN:',
    'END:',
    ';',
    ':',
    ',',
    '=',
    '"',
    '\\',
    '\r\n',
    ' ',
    '0',
    '9',
    'Z',
    'T',
    '-',
    'COUNT=9',
    'VEVENT',
    'é',
  );
  fc.assert(
    fc.property(
      fc.array(fc.tuple(fc.nat(source.length), fc.nat(12), token), { minLength: 1, maxLength: 6 }),
      (edits) => {
        let bytes = source;
        for (const [at, remove, insert] of edits)
          bytes = Buffer.concat([
            bytes.subarray(0, at),
            Buffer.from(insert),
            bytes.subarray(at + remove),
          ]);
        inRange(bytes);
      },
    ),
    { numRuns: 1500 },
  );
});
