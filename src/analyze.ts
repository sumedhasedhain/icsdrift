import { all, first, parse, unescapeText } from './parse.ts';
import type { Component, Position, Property } from './parse.ts';
import { Budget, instances, LimitError, parseRule } from './rrule.ts';
import type { Rule } from './rrule.ts';
import { RULES, SEVERITIES } from './rules.ts';
import type { Finding, Report } from './rules.ts';
import {
  DAY,
  formatDate,
  formatIso,
  formatOffset,
  formatSpan,
  formatWall,
  ianaZone,
  parseDateValue,
  parseDuration,
  resolveLocal,
  UTC,
  wallOf,
} from './time.ts';
import type { DateValue, Resolved, Zone } from './time.ts';
import { checkOffsetChain, EmbeddedZone, embeddedZone } from './vtimezone.ts';

export interface Options {
  /** Occurrences are examined until `years` after this date or DTSTART, whichever is later. */
  asOf: number;
  years: number;
  /** Per event. */
  maxOccurrences: number;
}

export const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FINDINGS = 1000;
const WORK_LIMIT = 60_000_000;
const OCCURRENCE_COST = 100;

export const defaultOptions = (): Options => ({
  asOf: Math.floor(Date.now() / DAY) * DAY,
  years: 5,
  maxOccurrences: 10_000,
});

export interface Occurrence {
  /** Clock reading as written, or as the rule generates it. */
  wall: number;
  /** Absent for dates, floating times and unknown zones. */
  utc?: number;
  offset?: number;
  /** Whether the reading is skipped or repeated in its zone. */
  kind: Resolved['kind'];
  endWall?: number;
  endUtc?: number;
  /** What IANA data gives, when the file has its own definition of an IANA zone. */
  iana?: Resolved;
  /** The time is earlier than anything the file's VTIMEZONE defines. */
  uncovered?: true;
  source: 'DTSTART' | 'RRULE' | 'RDATE' | 'RECURRENCE-ID';
  /** The value this start comes from. RDATE and RECURRENCE-ID may bring a zone of their own. */
  from: Moment;
  cancelled?: true;
}

export type Timing = 'date' | 'floating' | 'utc' | 'zoned' | 'unresolved';

export interface EventReport extends Position {
  endLine?: number;
  uid: string;
  summary: string;
  timing: Timing;
  tzid?: string;
  /** Where the offsets come from. */
  zoneSource?: 'file' | 'iana';
  rrule?: string;
  occurrences: Occurrence[];
  /** False when the series goes on after the last occurrence listed. */
  complete: boolean;
}

export interface Analysis {
  findings: Finding[];
  events: EventReport[];
}

export interface Zones {
  tzid: string;
  file?: EmbeddedZone;
  iana?: Zone;
}

/** A date or date-time property value together with what is known about its zone. */
export interface Moment {
  value: DateValue;
  timing: Timing;
  zones?: Zones;
  at: Position;
  /** Second half of an RDATE period. */
  period?: string;
}

interface Located extends Resolved {
  iana?: Resolved;
  uncovered?: true;
}

interface Context {
  options: Options;
  budget: Budget;
  report: Report;
  zones: (tzid: string, at: Position) => Zones;
}

export function analyze(bytes: Uint8Array, options: Options): Analysis {
  const findings: Finding[] = [];
  const omitted: Finding[] = [];
  const report: Report = (rule, { line, column }, message, severity) => {
    const finding = { rule, severity: severity ?? RULES[rule].severity, message, line, column };
    (findings.length < MAX_FINDINGS ? findings : omitted).push(finding);
  };
  const events: EventReport[] = [];

  if (bytes.byteLength > MAX_BYTES) {
    report(
      'not-evaluated',
      { line: 1, column: 1 },
      `The input is larger than ${MAX_BYTES / 1024 / 1024} MB and was not read.`,
      'error',
    );
    return { findings, events };
  }

  const budget = new Budget(WORK_LIMIT);
  for (const root of parse(bytes, report)) {
    if (root.name === 'VCALENDAR')
      for (const event of checkCalendar(root, options, budget, report)) events.push(event);
    else report('structure', root, `${root.name} is outside BEGIN:VCALENDAR.`);
  }
  if (omitted.length > 0) {
    const worst = SEVERITIES.findLast((s) => omitted.some((f) => f.severity === s))!;
    findings.push({
      rule: 'not-evaluated',
      severity: worst,
      message: `${omitted.length} more findings are not listed.`,
      line: 1,
      column: 1,
    });
  }
  findings.sort((a, b) => a.line - b.line || a.column - b.column);
  return { findings, events };
}

function checkCalendar(
  calendar: Component,
  options: Options,
  budget: Budget,
  report: Report,
): EventReport[] {
  requireOnce(calendar, ['VERSION', 'PRODID'], [], report);

  const definitions = new Map<string, EmbeddedZone>();
  for (const component of calendar.children) {
    if (component.name !== 'VTIMEZONE') continue;
    const zone = embeddedZone(component, budget, report);
    if (zone && definitions.has(zone.name))
      report('duplicate-property', component, `TZID ${zone.name} is defined more than once.`);
    else if (zone) definitions.set(zone.name, zone);
  }
  const ctx: Context = { options, budget, report, zones: zoneTable(definitions, report) };

  // Events by UID, with the changed occurrences of a series kept beside it.
  const byUid = new Map<string, { all: Component[]; master?: Component; changes: Component[] }>();
  const components = calendar.children.filter((c) => c.name === 'VEVENT');
  for (const event of components) {
    checkEventProperties(event, calendar, report);
    const uid = first(event, 'UID')?.value.trim() ?? '';
    const group = byUid.get(uid) ?? { all: [], changes: [] };
    byUid.set(uid, group);
    group.all.push(event);
    if (first(event, 'RECURRENCE-ID')) group.changes.push(event);
    else group.master ??= event;
  }

  const reports: EventReport[] = [];
  let unchecked = 0;
  for (const event of components) {
    const uid = first(event, 'UID')?.value.trim() ?? '';
    const { all: siblings, master, changes } = byUid.get(uid)!;
    // Events without a UID have nothing in common.
    const grouped = uid !== '';
    // Changed occurrences are read together with the event they belong to.
    if (grouped && master && first(event, 'RECURRENCE-ID')) continue;
    try {
      const result = checkEvent(event, grouped && event === master ? changes : [], ctx);
      if (result) reports.push(result);
      if (grouped && event === (master ?? siblings[0])) checkDuplicates(siblings, ctx);
    } catch (error) {
      if (!(error instanceof LimitError)) throw error;
      if (unchecked++ === 0)
        report('not-evaluated', event, `Not checked from here on: ${error.message}.`, 'error');
    }
  }

  for (const zone of definitions.values()) {
    const times = reports.flatMap((r) =>
      r.occurrences.flatMap((o) => (o.from.zones?.file === zone ? (o.utc ?? []) : [])),
    );
    if (times.length === 0) continue;
    const [from, to] = times.reduce(
      ([low, high], t) => [Math.min(low, t), Math.max(high, t)],
      [Infinity, -Infinity],
    );
    checkOffsetChain(zone, from, to, report);
  }
  return reports;
}

function requireOnce(
  component: Component,
  required: string[],
  optional: string[],
  report: Report,
): void {
  for (const name of [...required, ...optional]) {
    const found = all(component, name);
    if (found.length === 0 && required.includes(name))
      report('missing-property', component, `${component.name} has no ${name}.`);
    if (found[1])
      report('duplicate-property', found[1], `${component.name} has more than one ${name}.`);
  }
}

function checkEventProperties(event: Component, calendar: Component, report: Report): void {
  // DTSTART may be left out only when the calendar has a METHOD (RFC 5545 3.6.1).
  const start = first(calendar, 'METHOD') ? [] : ['DTSTART'];
  requireOnce(
    event,
    ['UID', 'DTSTAMP', ...start],
    ['DTSTART', 'DTEND', 'DURATION', 'SEQUENCE', 'RECURRENCE-ID', 'SUMMARY'].filter(
      (name) => !start.includes(name),
    ),
    report,
  );
  const sequence = first(event, 'SEQUENCE');
  if (sequence && !/^\d{1,10}$/.test(sequence.value.trim()))
    report(
      'invalid-value',
      sequence.valueAt,
      `SEQUENCE "${sequence.value}" is not a whole number.`,
    );
  const stamp = first(event, 'DTSTAMP');
  if (stamp && !parseDateValue(stamp.value.trim())?.isUtc)
    report('invalid-value', stamp.valueAt, `DTSTAMP "${stamp.value}" is not a UTC date-time.`);
  for (const name of ['SUMMARY', 'DESCRIPTION', 'LOCATION'])
    for (const property of all(event, name)) {
      const bad = property.value.replace(/\\[\\;,nN]/g, '').match(/\\.?/s);
      if (bad)
        report('text-escape', property, `${name} contains "${bad[0]}", which is not an escape.`);
    }
}

function zoneTable(definitions: Map<string, EmbeddedZone>, report: Report): Context['zones'] {
  const cache = new Map<string, Zones>();
  const folded = new Map([...definitions].map(([name, zone]) => [name.toLowerCase(), zone]));
  return (tzid, at) => {
    let zones = cache.get(tzid);
    if (zones) return zones;
    const file = definitions.get(tzid) ?? folded.get(tzid.toLowerCase());
    // Some producers prefix the IANA name: "/example.org/20260101_1/America/New_York".
    const tail = tzid.split('/');
    const iana =
      ianaZone(tzid) ??
      (tzid.startsWith('/')
        ? (ianaZone(tail.slice(-3).join('/')) ?? ianaZone(tail.slice(-2).join('/')))
        : undefined);
    zones = { tzid, ...(file && { file }), ...(iana && { iana }) };
    cache.set(tzid, zones);
    if (!file && !iana)
      report('tzid-unresolved', at, `TZID "${tzid}" has no VTIMEZONE and is not an IANA name.`);
    else if (!file) report('tzid-no-vtimezone', at, `The file has no VTIMEZONE for "${tzid}".`);
    else if (!iana)
      report('tzid-not-iana', at, `"${tzid}" is not an IANA name; its VTIMEZONE is used as it is.`);
    return zones;
  };
}

/** Reads a property holding one or more dates or date-times. */
function readMoments(property: Property, ctx: Context): Moment[] {
  const { report } = ctx;
  const declared = property.params.get('VALUE')?.[0]?.toUpperCase() ?? 'DATE-TIME';
  const tzid = property.params.get('TZID')?.[0];
  const at = property.valueAt;
  const moments: Moment[] = [];
  for (const item of property.value.split(',')) {
    const [text = '', period] =
      declared === 'PERIOD' ? item.trim().split('/') : ([item.trim()] as const);
    const value = parseDateValue(text);
    if (!value) {
      const hint = /[+-]\d{4}$/.test(text) ? ' A UTC offset is not allowed here.' : '';
      report(
        'invalid-value',
        at,
        `${property.name} "${text}" is not a date (20260131) or date-time (20260131T090000).${hint}`,
      );
      continue;
    }
    if (value.isDate !== (declared === 'DATE'))
      report(
        'invalid-value',
        at,
        value.isDate
          ? `${property.name} is a date, so it needs VALUE=DATE.`
          : `${property.name} has VALUE=DATE but "${text}" is a date-time.`,
      );
    if (tzid !== undefined && (value.isUtc || value.isDate))
      report(
        'tzid-on-utc',
        property,
        `${property.name} has TZID=${tzid}, but "${text}" is ${value.isUtc ? 'UTC' : 'a date'}.`,
      );
    const moment: Moment = { value, timing: 'floating', at, ...(period && { period }) };
    if (value.isDate) moment.timing = 'date';
    else if (value.isUtc) moment.timing = 'utc';
    else if (tzid !== undefined) {
      moment.zones = ctx.zones(tzid, property);
      moment.timing = moment.zones.file || moment.zones.iana ? 'zoned' : 'unresolved';
    }
    moments.push(moment);
    ctx.budget.spend(20);
  }
  return moments;
}

const readMoment = (component: Component, name: string, ctx: Context) => {
  const property = first(component, name);
  return property && readMoments(property, ctx)[0];
};

/** The instant of a clock reading in the zone of a moment; undefined if it has no instant. */
function locate(wall: number, moment: Moment): Located | undefined {
  if (moment.timing === 'utc') return resolveLocal(wall, UTC);
  const { file, iana } = moment.zones ?? {};
  const byIana = iana && resolveLocal(wall, iana);
  if (!file) return byIana;
  const byFile: Located = resolveLocal(wall, file);
  if (byIana) byFile.iana = byIana;
  if (byFile.utc < file.coveredFrom) byFile.uncovered = true;
  return byFile;
}

const drifts = (o: { utc?: number; iana?: Resolved; uncovered?: true }) =>
  o.iana !== undefined && o.iana.utc !== o.utc && !o.uncovered;

/** Identity of a start time: EXDATE and RECURRENCE-ID match on this. */
function keyOf(timing: Timing, wall: number, utc: number | undefined): string {
  return utc === undefined ? `${timing === 'date' ? 'date' : 'local'} ${wall}` : `utc ${utc}`;
}

const show = (moment: Moment) =>
  moment.timing === 'date'
    ? formatDate(moment.value.wall)
    : `${formatWall(moment.value.wall)}${moment.timing === 'utc' ? 'Z' : ''}`;

function checkEvent(
  event: Component,
  overrides: Component[],
  ctx: Context,
): EventReport | undefined {
  const { report } = ctx;
  const start = readMoment(event, 'DTSTART', ctx);
  if (!start) return undefined;

  const duration = readLength(event, start, ctx);
  const occurrence = (
    wall: number,
    from: Moment,
    source: Occurrence['source'],
    length = duration,
  ): Occurrence => {
    ctx.budget.spend(OCCURRENCE_COST);
    const located = from.timing === 'date' ? undefined : locate(wall, from);
    return {
      wall,
      ...(located ?? { kind: 'ok' }),
      ...length?.(wall, located, from),
      source,
      from,
    };
  };

  if (start.timing === 'floating') {
    const hint = event.properties.some((p) => p.name === 'RRULE') ? ' and each repetition' : '';
    report(
      'floating-time',
      start.at,
      `${show(start)} has no Z and no TZID, so the event${hint} happens at that clock time in each viewer's own zone.`,
    );
  }

  const exdates = all(event, 'EXDATE').flatMap((p) => readMoments(p, ctx));
  const changes = overrides.flatMap((component) => {
    const property = first(component, 'RECURRENCE-ID')!;
    const id = readMoments(property, ctx)[0];
    if (property.params.has('RANGE'))
      report(
        'not-evaluated',
        property,
        'RANGE=THISANDFUTURE is applied to the named occurrence only.',
      );
    return id ? [{ id, component }] : [];
  });

  // Look far enough ahead to decide whether every EXDATE and RECURRENCE-ID matches.
  const from = new Date(Math.max(start.value.wall, ctx.options.asOf));
  const horizon = wallOf(
    from.getUTCFullYear() + ctx.options.years,
    from.getUTCMonth() + 1,
    from.getUTCDate(),
  );
  let end = horizon;
  for (const { value } of [...exdates, ...changes.map((c) => c.id)])
    end = Math.max(end, value.wall + 2 * DAY);

  const found = new Map<string, Occurrence>();
  const add = (o: Occurrence, timing: Timing) => {
    const key = keyOf(timing, o.wall, o.utc);
    if (!found.has(key)) found.set(key, o);
  };
  add(occurrence(start.value.wall, start, 'DTSTART'), start.timing);

  const series = expandRule(event, start, end, ctx, (wall) =>
    add(occurrence(wall, start, 'RRULE'), start.timing),
  );
  for (const property of all(event, 'RDATE'))
    for (const moment of readMoments(property, ctx)) {
      const length = moment.period ? periodLength(moment, ctx) : duration;
      add(occurrence(moment.value.wall, moment, 'RDATE', length), moment.timing);
    }

  const lastChecked = series.stoppedAt ?? Infinity;
  const occurrences = applyExceptions(found, start, exdates, changes, lastChecked, ctx);
  occurrences.sort((a, b) => (a.utc ?? a.wall) - (b.utc ?? b.wall));
  reportOccurrences(occurrences, start, ctx);

  return {
    uid: first(event, 'UID')?.value.trim() ?? '',
    summary: unescapeText(first(event, 'SUMMARY')?.value ?? ''),
    line: event.line,
    column: event.column,
    ...(event.endLine && { endLine: event.endLine }),
    timing: start.timing,
    ...(start.zones && { tzid: start.zones.file?.name ?? start.zones.tzid }),
    ...(start.timing === 'zoned' && { zoneSource: start.zones?.file ? 'file' : 'iana' }),
    ...(series.text !== undefined && { rrule: series.text }),
    occurrences,
    complete: series.complete,
  };
}

type Length = (
  wall: number,
  located: Resolved | undefined,
  from: Moment,
) => { endWall: number; endUtc?: number };

/** Exact lengths are added to the instant, nominal days to the calendar (RFC 5545 3.8.5.3). */
const nominal =
  (days: number, exact: number): Length =>
  (wall, located, from) => {
    if (!located) return { endWall: wall + days * DAY + exact };
    const day = days === 0 ? located : (locate(wall + days * DAY, from) ?? located);
    const endUtc = day.utc + exact;
    const zone = from.zones?.file ?? from.zones?.iana ?? UTC;
    return { endUtc, endWall: endUtc + zone.offsetAt(endUtc) };
  };

function readLength(event: Component, start: Moment, ctx: Context): Length | undefined {
  const { report } = ctx;
  const property = first(event, 'DURATION');
  const end = readMoment(event, 'DTEND', ctx);
  if (property && first(event, 'DTEND'))
    report('duplicate-property', property, 'VEVENT has both DTEND and DURATION.');
  if (end) {
    if (
      (end.timing === 'date') !== (start.timing === 'date') ||
      (end.timing === 'floating') !== (start.timing === 'floating')
    ) {
      const form = { date: 'a date', floating: 'a floating time' } as Record<Timing, string>;
      const describe = (m: Moment) => form[m.timing] ?? 'a time with a zone';
      report('end-type', end.at, `DTEND is ${describe(end)}, but DTSTART is ${describe(start)}.`);
      return undefined;
    }
    const [a, b] = [locate(start.value.wall, start), locate(end.value.wall, end)];
    if ((a === undefined) !== (b === undefined)) return undefined;
    const length = a && b ? b.utc - a.utc : end.value.wall - start.value.wall;
    if (length <= 0) {
      const instants = a && b ? ` (${formatIso(b.utc)} and ${formatIso(a.utc)})` : '';
      report(
        'end-before-start',
        end.at,
        `DTEND ${show(end)} is ${length === 0 ? 'equal to' : 'before'} DTSTART ${show(start)}${instants}.`,
        length === 0 ? 'warning' : 'error',
      );
    }
    // With different zones the end has a definition of its own that can be wrong.
    if (b && drifts(b) && end.zones !== start.zones)
      report(
        'vtimezone-drift',
        end.at,
        `DTEND ${show(end)} is ${formatIso(b.utc)} by the file's definition of ${end.zones!.tzid}, but ${formatIso(b.iana!.utc)} by IANA.`,
      );
    if (b?.kind === 'gap' && !drifts(b))
      report(
        'time-in-gap',
        end.at,
        `DTEND ${show(end)} does not exist in ${end.zones!.tzid}: clocks skip it.`,
      );
    return start.timing === 'date' ? nominal(length / DAY, 0) : nominal(0, length);
  }
  if (property) {
    const duration = parseDuration(property.value.trim());
    if (!duration) {
      report('invalid-value', property.valueAt, `DURATION "${property.value}" is not a duration.`);
      return undefined;
    }
    if (start.timing === 'date' && duration.exact !== 0)
      report(
        'invalid-value',
        property.valueAt,
        'The DURATION of an all-day event must be in days.',
      );
    if (duration.days * DAY + duration.exact < 0)
      report('end-before-start', property.valueAt, `DURATION ${property.value} is negative.`);
    return nominal(duration.days, duration.exact);
  }
  return start.timing === 'date' ? nominal(1, 0) : undefined;
}

function periodLength(moment: Moment, ctx: Context): Length | undefined {
  const duration = parseDuration(moment.period!);
  if (duration) return nominal(duration.days, duration.exact);
  const end = parseDateValue(moment.period!);
  if (end && end.isUtc === moment.value.isUtc && !end.isDate) {
    const at = { ...moment, value: end };
    const [a, b] = [locate(moment.value.wall, moment), locate(end.wall, at)];
    return nominal(0, a && b ? b.utc - a.utc : end.wall - moment.value.wall);
  }
  ctx.report('invalid-value', moment.at, `RDATE period "${moment.period}" has no valid end.`);
  return undefined;
}

interface Series {
  text?: string;
  complete: boolean;
  /** Where the expansion stopped although the series goes on. */
  stoppedAt?: number;
}

function expandRule(
  event: Component,
  start: Moment,
  end: number,
  ctx: Context,
  add: (wall: number) => void,
): Series {
  const { report, options, budget } = ctx;
  const [property, second] = all(event, 'RRULE');
  if (!property) return { complete: true };
  if (second) {
    report('multiple-rrule', second, 'Only DTSTART and RDATE are examined for this event.');
    return { complete: false, stoppedAt: start.value.wall };
  }
  if (first(event, 'RECURRENCE-ID'))
    report('not-evaluated', property, 'RRULE is ignored on an event with a RECURRENCE-ID.');
  const text = property.value.trim();
  const parsed = parseRule(text);
  if (parsed.until) checkUntilType(parsed.until, start, property, report);
  const { rule } = parsed;
  if (!rule || first(event, 'RECURRENCE-ID')) {
    if (parsed.errors.length > 0)
      report('invalid-rrule', property.valueAt, `${parsed.errors.join('; ')}.`);
    else if (parsed.unsupported)
      report(
        'not-evaluated',
        property.valueAt,
        `${parsed.unsupported}, so its occurrences were not checked.`,
      );
    return { text, complete: false, stoppedAt: start.value.wall };
  }

  if (start.timing === 'utc')
    report(
      'utc-recurrence',
      start.at,
      `The event repeats at ${formatWall(start.value.wall).slice(11)} UTC all year, so its local time changes with DST.`,
    );
  if (!rule.count && !rule.until)
    report('unbounded-recurrence', property, 'RRULE has neither COUNT nor UNTIL.');
  checkShortMonths(rule, start, property, report);

  const allowed = untilTest(rule.until, start);
  if (rule.until && !allowed(start.value.wall))
    report('until-before-start', property.valueAt, `UNTIL is before DTSTART ${show(start)}.`);

  const last = rule.until ? rule.until.wall + 2 * DAY : Infinity;
  let count = 1;
  let isFirst = true;
  let dropped: number | undefined;
  for (const wall of instances(rule, start.value, Math.min(end, last), budget)) {
    if (isFirst && wall !== start.value.wall)
      report(
        'dtstart-not-in-rule',
        start.at,
        `DTSTART ${show(start)} does not match ${text}. The first date that does is ${formatDate(wall)}.`,
      );
    isFirst = false;
    if (wall === start.value.wall) continue;
    if (count === rule.count) return { text, complete: true };
    // Skipped hours can put a later reading at an earlier instant, so do not stop at the first
    // occurrence that UNTIL excludes.
    if (!allowed(wall)) {
      dropped ??= wall;
      continue;
    }
    if (count >= options.maxOccurrences) {
      report(
        'not-evaluated',
        property,
        `Only the first ${count} occurrences were checked (until ${formatDate(wall)}). Use --max-occurrences to raise the limit.`,
      );
      return { text, complete: false, stoppedAt: wall };
    }
    count++;
    add(wall);
  }
  if (isFirst)
    report(
      'dtstart-not-in-rule',
      start.at,
      `${text} generates no occurrence up to ${formatDate(Math.min(end, last))}.`,
    );
  if (dropped !== undefined && !rule.until!.isDate) {
    const written = formatDate(rule.until!.wall);
    if (formatDate(dropped) === written)
      report(
        'until-drops-last-day',
        property.valueAt,
        `UNTIL ends the series before the occurrence at ${formatWall(dropped)}, which is on the same date.`,
      );
  }
  if (count === rule.count || (rule.until && last <= end)) return { text, complete: true };
  return { text, complete: false, stoppedAt: end };
}

function checkUntilType(until: DateValue, start: Moment, at: Property, report: Report): void {
  const form = (v: { isDate: boolean; isUtc: boolean }) =>
    v.isDate ? 'a date' : v.isUtc ? 'a UTC time' : 'a local time';
  const required = {
    isDate: start.timing === 'date',
    isUtc: start.timing !== 'date' && start.timing !== 'floating',
  };
  if (until.isDate === required.isDate && until.isUtc === required.isUtc) return;
  const kind = {
    date: 'a date',
    floating: 'a floating time',
    utc: 'UTC',
    zoned: 'a time with a TZID',
    unresolved: 'a time with a TZID',
  }[start.timing];
  report(
    'until-type',
    at.valueAt,
    `UNTIL is ${form(until)}, but DTSTART is ${kind}, so UNTIL must be ${form(required)}.`,
  );
}

/** Whether UNTIL lets an occurrence through. Mismatched forms are read leniently, by local date or time. */
function untilTest(until: DateValue | undefined, start: Moment): (wall: number) => boolean {
  if (!until) return () => true;
  if (start.timing === 'date') return (wall) => wall <= until.wall;
  if (until.isDate) return (wall) => wall < until.wall + DAY;
  if (!until.isUtc) return (wall) => wall <= until.wall;
  return (wall) => (locate(wall, start)?.utc ?? wall) <= until.wall;
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

function checkShortMonths(rule: Rule, start: Moment, at: Property, report: Report): void {
  if (rule.byDay || rule.byWeekNo || rule.byYearDay || rule.bySetPos) return;
  const startMonth = new Date(start.value.wall).getUTCMonth();
  let months: number[];
  if (rule.freq === 'MONTHLY') months = MONTHS.map((_, k) => (startMonth + k * rule.interval) % 12);
  else if (rule.freq === 'YEARLY')
    months = rule.byMonthDay ? MONTHS.map((_, i) => i) : [startMonth];
  else return;
  if (rule.byMonth)
    months =
      rule.freq === 'YEARLY'
        ? rule.byMonth.map((m) => m - 1)
        : months.filter((m) => rule.byMonth!.includes(m + 1));
  const days = rule.byMonthDay ?? [new Date(start.value.wall).getUTCDate()];
  const earliest = days.some((d) => d < 0) ? 0 : Math.min(...days);
  const lengthIn = (year: number, m: number) => new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
  const short = [...new Set(months)]
    .sort((a, b) => a - b)
    .filter((m) => lengthIn(2027, m) < earliest);
  if (short.length > 0) {
    const names = short.map((m) =>
      m === 1 && earliest === 29 ? 'Feb outside leap years' : MONTHS[m],
    );
    report(
      'short-month-skip',
      at,
      `Day ${earliest} does not exist in ${names.join(', ')}; nothing happens then.`,
    );
  }
}

function applyExceptions(
  found: Map<string, Occurrence>,
  start: Moment,
  exdates: Moment[],
  changes: { id: Moment; component: Component }[],
  lastChecked: number,
  ctx: Context,
): Occurrence[] {
  const { report } = ctx;
  const match = (moment: Moment) => {
    const located = moment.timing === 'date' ? undefined : locate(moment.value.wall, moment);
    return keyOf(moment.timing, moment.value.wall, located?.utc);
  };
  const byDay = new Map([...found.values()].map((o) => [formatDate(o.wall), o]));
  const explain = (moment: Moment) => {
    if ((moment.timing === 'date') !== (start.timing === 'date'))
      return ` It is ${moment.timing === 'date' ? 'a date, but the event has times' : 'a date-time, but the event is all-day'}.`;
    if ((moment.timing === 'floating') !== (start.timing === 'floating'))
      return moment.timing === 'floating' ? ' It has no TZID.' : ' The event is floating.';
    const same = byDay.get(formatDate(moment.value.wall));
    return same ? ` The occurrence on that day starts at ${formatWall(same.wall).slice(11)}.` : '';
  };
  // Without a zone, times in different forms cannot be compared; tzid-unresolved is reported.
  const undecidable = (m: Moment) =>
    (start.timing === 'unresolved') !== (m.timing === 'unresolved') && m.timing !== 'date';

  const excluded = new Set<string>();
  for (const moment of exdates) {
    const key = match(moment);
    if (found.has(key)) excluded.add(key);
    else if (moment.value.wall > lastChecked)
      report('not-evaluated', moment.at, `EXDATE ${show(moment)} is after the last checked date.`);
    else if (!undecidable(moment))
      report(
        'exdate-no-match',
        moment.at,
        `EXDATE ${show(moment)} does not equal the start of any occurrence.${explain(moment)}`,
      );
  }

  const changed = new Map<string, Occurrence>();
  for (const { id, component } of changes) {
    const key = match(id);
    if (!found.has(key)) {
      if (id.value.wall > lastChecked)
        report('not-evaluated', id.at, `RECURRENCE-ID ${show(id)} is after the last checked date.`);
      else if (!undecidable(id))
        report(
          'recurrence-id-no-match',
          id.at,
          `RECURRENCE-ID ${show(id)} does not equal the start of any occurrence.${explain(id)}`,
        );
    } else if (excluded.has(key)) {
      report(
        'recurrence-id-no-match',
        id.at,
        `The occurrence ${show(id)} is removed by an EXDATE.`,
      );
    }
    const moment = readMoment(component, 'DTSTART', ctx);
    if (!moment) continue;
    if (moment.timing === 'floating')
      report('floating-time', moment.at, `${show(moment)} has no Z and no TZID.`);
    const located = moment.timing === 'date' ? undefined : locate(moment.value.wall, moment);
    const replacement: Occurrence = {
      wall: moment.value.wall,
      ...(located ?? { kind: 'ok' }),
      ...readLength(component, moment, ctx)?.(moment.value.wall, located, moment),
      source: 'RECURRENCE-ID',
      from: moment,
    };
    if (first(component, 'STATUS')?.value.trim().toUpperCase() === 'CANCELLED')
      replacement.cancelled = true;
    changed.set(found.has(key) ? key : `unmatched ${changed.size}`, replacement);
  }

  const result: Occurrence[] = [];
  for (const [key, o] of found) if (!excluded.has(key) && !changed.has(key)) result.push(o);
  if (result.length + changed.size === 0)
    report('empty-recurrence', start.at, 'EXDATE removes every occurrence of this event.');
  return [...result, ...changed.values()];
}

/** Findings that summarise the occurrences of an event, separately for each zone they are in. */
function reportOccurrences(all: Occurrence[], start: Moment, { report }: Context): void {
  const byZone = new Map<Zones, Occurrence[]>();
  for (const o of all) {
    const { zones } = o.from;
    if (!zones) continue; // Dates, floating times and UTC cannot go wrong this way.
    const group = byZone.get(zones);
    if (group) group.push(o);
    else byZone.set(zones, [o]);
  }
  for (const [zones, occurrences] of byZone)
    reportZone(
      occurrences,
      all.length,
      zones,
      zones === start.zones ? start.at : occurrences[0]!.from.at,
      report,
    );
}

function reportZone(
  occurrences: Occurrence[],
  total: number,
  zones: Zones,
  at: Position,
  report: Report,
): void {
  const { tzid } = zones;
  const share = (n: number) => (total === 1 ? 'The event' : `${n} of ${total} occurrences`);

  const drifting = occurrences.filter(drifts);
  if (drifting[0]) {
    const { wall, utc, iana } = drifting[0];
    const shift = iana!.utc - utc!;
    const line = zones.file?.component.line;
    report(
      'vtimezone-drift',
      at,
      `${share(drifting.length)}: the VTIMEZONE${line ? ` on line ${line}` : ''} disagrees with IANA. First on ${formatWall(wall)}: ` +
        `the file gives ${formatIso(utc!)} (${formatOffset(wall - utc!)}), IANA gives ${formatIso(iana!.utc)} (${formatOffset(wall - iana!.utc)}). ` +
        `Clients that use IANA data show it ${formatSpan(shift)} ${shift > 0 ? 'later' : 'earlier'}.`,
    );
  }

  const uncovered = occurrences.filter((o) => o.uncovered);
  if (uncovered[0]) {
    const wrong = uncovered.filter((o) => o.iana && o.iana.utc !== o.utc);
    const guess = wrong[0]
      ? ` Reading them with the first TZOFFSETFROM is ${formatSpan(wrong[0].iana!.utc - wrong[0].utc!)} off from IANA.`
      : '';
    report(
      'vtimezone-uncovered',
      at,
      `${share(uncovered.length)}: ${formatWall(uncovered[0].wall)} is before the first onset in the VTIMEZONE.${guess}`,
    );
  }

  // Whether a time is skipped is a fact about the place, so prefer IANA data for it.
  const kindOf = (o: Occurrence) => (o.iana ?? o).kind;
  const gaps = occurrences.filter((o) => kindOf(o) === 'gap');
  if (gaps[0]) {
    const { utc } = gaps[0].iana ?? (gaps[0] as Resolved);
    const zone = zones.iana ?? zones.file;
    const shown = zone ? formatWall(utc + zone.offsetAt(utc)) : '';
    report(
      'time-in-gap',
      at,
      `${share(gaps.length)}: ${formatWall(gaps[0].wall)} does not exist in ${tzid}, because clocks skip it. RFC 5545 reads it as ${shown}.`,
    );
  }
  const repeats = occurrences.filter((o) => kindOf(o) === 'overlap');
  if (repeats[0])
    report(
      'time-ambiguous',
      at,
      `${share(repeats.length)}: ${formatWall(repeats[0].wall)} happens twice in ${tzid}. RFC 5545 means the first, ${formatIso((repeats[0].iana ?? repeats[0]).utc!)}.`,
    );
}

function checkDuplicates(events: Component[], ctx: Context): void {
  const seen = new Map<string, Component>();
  for (const event of events) {
    const id = first(event, 'RECURRENCE-ID');
    const key = id ? `${id.params.get('TZID')?.[0] ?? ''}:${id.value.trim()}` : '';
    const earlier = seen.get(key);
    seen.set(key, event);
    if (!earlier) continue;
    const sequence = (c: Component) => first(c, 'SEQUENCE')?.value.trim() ?? '0';
    const [a, b] = [sequence(earlier), sequence(event)];
    const what = key ? 'UID and RECURRENCE-ID' : 'UID';
    ctx.report(
      'duplicate-uid',
      first(event, 'UID') ?? event,
      a === b
        ? `This event has the same ${what} and SEQUENCE (${a}) as the one on line ${earlier.line}.`
        : `This event has the same ${what} as the one on line ${earlier.line}, with SEQUENCE ${b} instead of ${a}. A file should hold only the current version.`,
      a === b ? 'error' : 'warning',
    );
  }
}
