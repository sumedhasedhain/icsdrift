import { analyze } from '../src/analyze.ts';
import type { Analysis, EventReport, Options } from '../src/analyze.ts';
import type { RuleId } from '../src/rules.ts';
import { formatWall, wallOf } from '../src/time.ts';

export const options: Options = { asOf: wallOf(2020, 1, 1), years: 5, maxOccurrences: 10_000 };

export const encode = (lines: string[]) => new TextEncoder().encode(lines.join('\r\n') + '\r\n');

export const calendar = (...body: string[]) => [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//icsdrift//tests//EN',
  ...body,
  'END:VCALENDAR',
];

export const vevent = (...body: string[]) => [
  'BEGIN:VEVENT',
  'UID:1@example.com',
  'DTSTAMP:20200101T000000Z',
  ...body,
  'END:VEVENT',
];

/** US Eastern time from the VTIMEZONE example in RFC 5545 3.6.5: the rules since 2007. */
export const newYork = [
  'BEGIN:VTIMEZONE',
  'TZID:America/New_York',
  'BEGIN:STANDARD',
  'DTSTART:20071104T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'TZNAME:EST',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:20070311T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'END:DAYLIGHT',
  'END:VTIMEZONE',
];

/** The same zone with the rules in force from 1987 to 2006, never updated. */
export const oldNewYork = [
  'BEGIN:VTIMEZONE',
  'TZID:America/New_York',
  'BEGIN:STANDARD',
  'DTSTART:19671029T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:19870405T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'END:DAYLIGHT',
  'END:VTIMEZONE',
];

export const run = (lines: string[], changes: Partial<Options> = {}): Analysis =>
  analyze(encode(lines), { ...options, ...changes });

export const rules = (analysis: Analysis): RuleId[] => analysis.findings.map((f) => f.rule);

export const walls = (event: EventReport) => event.occurrences.map((o) => formatWall(o.wall));
