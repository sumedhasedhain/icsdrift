import { isAbsolute, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Analysis, EventReport, Occurrence, Options } from './analyze.ts';
import { RULES, SEVERITIES } from './rules.ts';
import type { Finding, RuleId, RuleInfo, Severity } from './rules.ts';
import {
  DAY_NAMES,
  formatDate,
  formatIso,
  formatOffset,
  formatSpan,
  formatWall,
  weekday,
} from './time.ts';
import type { Zone } from './time.ts';

export const VERSION = '0.1.0';
export const TZDATA = process.versions.tz ?? 'unknown';

export interface FileResult extends Analysis {
  file: string;
}

/**
 * Makes text from a calendar safe to print: control characters could drive the terminal, and
 * bidirectional controls could disguise what is shown.
 */
export const printable = (text: string) =>
  text.replace(
    // eslint-disable-next-line no-control-regex -- these are the characters to remove
    /[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (c) => (c === '\n' ? ' ' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`),
  );

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function countSeverities(findings: Finding[]): Record<Severity, number> {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) counts[finding.severity]++;
  return counts;
}

export const reaches = (findings: Finding[], threshold: Severity) =>
  findings.some((f) => SEVERITIES.indexOf(f.severity) >= SEVERITIES.indexOf(threshold));

export function checkText(results: FileResult[], options: Options): string {
  const out: string[] = [];
  for (const { file, findings } of results) {
    if (findings.length === 0) continue;
    out.push(printable(file));
    for (const f of findings)
      out.push(
        `  ${`${f.line}:${f.column}`.padEnd(8)}${f.severity.padEnd(9)}${f.rule}`,
        ...wrap(printable(f.message), 86).map((line) => `          ${line}`),
      );
    out.push('');
  }
  const { error, warning, info } = countSeverities(results.flatMap((r) => r.findings));
  const events = results.reduce((n, r) => n + r.events.length, 0);
  out.push(
    `${plural(results.length, 'file')}, ${plural(events, 'event')}: ` +
      `${plural(error, 'error')}, ${plural(warning, 'warning')}, ${info} info`,
    `Checked against IANA tzdata ${TZDATA}. Repeating events followed for ${plural(options.years, 'year')} after ${formatDate(options.asOf)} or their start.`,
  );
  if (error + warning + info > 0)
    out.push('Run "icsdrift explain RULE" for the reason and the fix.');
  return out.join('\n');
}

function wrap(text: string, width: number): string[] {
  const lines = [''];
  for (const word of text.split(' ')) {
    const line = lines.at(-1)!;
    if (line && line.length + word.length + 1 > width) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines;
}

const header = (options: Options) => ({
  tool: 'icsdrift',
  version: VERSION,
  tzdata: TZDATA,
  asOf: formatDate(options.asOf),
  years: options.years,
});

export const checkJson = (results: FileResult[], options: Options) => ({
  ...header(options),
  summary: countSeverities(results.flatMap((r) => r.findings)),
  files: results.map(({ file, findings, events }) => ({ file, events: events.length, findings })),
});

const LEVELS = { error: 'error', warning: 'warning', info: 'note' } as const;

/** SARIF 2.1.0, as read by code scanning services. */
export function checkSarif(results: FileResult[]) {
  const ids = Object.keys(RULES) as RuleId[];
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'icsdrift',
            version: VERSION,
            informationUri: 'https://github.com/sumedhasedhain/icsdrift',
            properties: { tzdata: TZDATA },
            rules: ids.map((id) => ({
              id,
              shortDescription: { text: RULES[id].title },
              fullDescription: { text: RULES[id].why },
              help: { text: `${RULES[id].fix} (${RULES[id].reference})` },
              defaultConfiguration: { level: LEVELS[RULES[id].severity] },
            })),
          },
        },
        columnKind: 'utf16CodeUnits',
        results: results.flatMap(({ file, findings }) =>
          findings.map((f) => ({
            ruleId: f.rule,
            ruleIndex: ids.indexOf(f.rule),
            level: LEVELS[f.severity],
            message: { text: f.message },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: toUri(file) },
                  region: { startLine: f.line, startColumn: f.column },
                },
              },
            ],
          })),
        ),
      },
    ],
  };
}

const toUri = (file: string) =>
  isAbsolute(file)
    ? pathToFileURL(file).href
    : file.split(sep).map(encodeURIComponent).join('/').replaceAll('%2F', '/');

export interface Row {
  /** Local time in the display zone, or as written when there is no instant. */
  local: string;
  weekday: string;
  offset?: string;
  utc?: string;
  end?: string;
  /** Local time for a client that uses IANA data instead of the file's VTIMEZONE. */
  ianaLocal?: string;
  ianaOffset?: string;
  ianaUtc?: string;
  /** Milliseconds from the file's reading to IANA's. */
  drift?: number;
  /** The end by IANA, where it is off by something other than the start. */
  ianaEnd?: string;
  written: string;
  kind: Occurrence['kind'];
  source: Occurrence['source'];
  cancelled?: true;
}

/** One occurrence as seen in a zone. */
export function toRow(o: Occurrence, zone: Zone | undefined, allDay: boolean): Row {
  const format = allDay ? formatDate : formatWall;
  const row = {
    written: format(o.wall),
    kind: (o.iana ?? o).kind,
    source: o.source,
    ...(o.cancelled && { cancelled: o.cancelled }),
  };
  if (o.utc === undefined)
    return {
      local: format(o.wall),
      weekday: DAY_NAMES[weekday(o.wall)]!,
      ...(o.endWall !== undefined && { end: format(o.endWall) }),
      ...row,
    };
  const offsetAt = (utc: number) =>
    zone ? zone.offsetAt(utc) : utc === o.utc ? o.offset! : o.iana!.offset;
  /** For an end that is not in the display zone, the zone of the event as IANA has it. */
  const ianaOffsetAt = (utc: number) => (zone ?? o.from.zones?.iana)?.offsetAt(utc) ?? o.offset!;
  const local = o.utc + offsetAt(o.utc);
  const drift = o.iana ? o.iana.utc - o.utc : 0;
  return {
    local: format(local),
    weekday: DAY_NAMES[weekday(local)]!,
    offset: formatOffset(offsetAt(o.utc)),
    utc: formatIso(o.utc),
    ...(o.endUtc !== undefined && {
      end: format(zone ? o.endUtc + zone.offsetAt(o.endUtc) : o.endWall!),
    }),
    ...(o.ianaEndUtc !== undefined &&
      o.ianaEndUtc - o.endUtc! !== drift && {
        ianaEnd: format(o.ianaEndUtc + ianaOffsetAt(o.ianaEndUtc)),
      }),
    ...(drift !== 0 && {
      ianaLocal: format(o.iana!.utc + offsetAt(o.iana!.utc)),
      ianaOffset: formatOffset(offsetAt(o.iana!.utc)),
      ianaUtc: formatIso(o.iana!.utc),
      drift,
    }),
    ...row,
  };
}

export interface Range {
  zone?: Zone;
  /** Clock reading, compared with the local time of each occurrence. */
  from?: number;
  count: number;
}

export function selectRows(event: EventReport, { zone, from, count }: Range) {
  const limit = from === undefined ? '' : formatDate(from);
  const rows: Row[] = [];
  const shown: Occurrence[] = [];
  let more = !event.complete;
  for (const o of event.occurrences) {
    const row = toRow(o, zone, event.timing === 'date');
    if (row.local < limit) continue;
    if (rows.length === count) {
      more = true;
      break;
    }
    rows.push(row);
    shown.push(o);
  }
  return { rows, shown, more };
}

export const TIMING = {
  date: 'all day',
  floating: 'floating time, the same clock reading everywhere',
  utc: 'UTC',
  zoned: '',
  unresolved: 'unknown zone, times as written',
} as const;

const describeZone = (event: EventReport) =>
  event.timing === 'zoned'
    ? `${event.tzid}, offsets from ${event.zoneSource === 'file' ? "the file's VTIMEZONE" : 'IANA'}`
    : `${event.tzid ? `${event.tzid}, ` : ''}${TIMING[event.timing]}`;

export function expandText(results: FileResult[], range: Range): string {
  const out: string[] = [];
  for (const { file, events } of results) {
    out.push(printable(file));
    if (events.length === 0) out.push('  No events.');
    for (const event of events) {
      const { rows, more } = selectRows(event, range);
      const shownIn = range.zone && event.occurrences.some((o) => o.utc !== undefined);
      out.push(
        '',
        `  ${printable(event.summary || event.uid || 'Untitled event')} (line ${event.line})`,
        `  ${printable(describeZone(event))}${shownIn ? `; shown in ${range.zone!.name}` : ''}`,
      );
      if (rows.length === 0) out.push('    No occurrences in this range.');
      for (const row of rows) {
        const end = row.end?.startsWith(row.local.slice(0, 10)) ? row.end.slice(11) : row.end;
        const notes = [
          row.drift &&
            `IANA: ${row.ianaLocal} ${row.ianaOffset} (${formatSpan(row.drift)} ${row.drift > 0 ? 'later' : 'earlier'})`,
          row.ianaEnd && `IANA: ends ${row.ianaEnd}`,
          row.kind === 'gap' && `written ${row.written}, skipped by DST`,
          row.kind === 'overlap' && 'happens twice, first taken',
          row.source === 'RECURRENCE-ID' && 'changed occurrence',
          row.cancelled && 'cancelled',
        ].filter(Boolean);
        out.push(
          `    ${row.weekday} ${row.local}${end ? ` - ${end}` : ''}${row.offset ? ` ${row.offset}` : ''}${notes.length ? `   ${notes.join('; ')}` : ''}`,
        );
      }
      if (more) out.push('    ...');
    }
    out.push('');
  }
  out.push(`IANA tzdata ${TZDATA}`);
  return out.join('\n');
}

export const expandJson = (results: FileResult[], range: Range, options: Options) => ({
  ...header(options),
  ...(range.zone && { shownIn: range.zone.name }),
  files: results.map(({ file, events }) => ({
    file,
    events: events.map((event) => {
      const { rows, more } = selectRows(event, range);
      const { uid, summary, line, timing, tzid, zoneSource, rrule } = event;
      return { uid, summary, line, timing, tzid, zoneSource, rrule, occurrences: rows, more };
    }),
  })),
});

export function explainText(id: RuleId): string {
  const rule: RuleInfo = RULES[id];
  return [
    `${id} (${rule.severity})`,
    rule.title,
    '',
    ...wrap(rule.why, 88),
    '',
    ...wrap(`Fix: ${rule.fix}`, 88),
    '',
    `Reference: ${rule.reference}`,
  ].join('\n');
}

export const listRules = () =>
  (Object.keys(RULES) as RuleId[])
    .map((id) => `${RULES[id].severity.padEnd(8)} ${id.padEnd(24)} ${RULES[id].title}`)
    .join('\n');
