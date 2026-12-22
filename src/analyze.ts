import { all, first, parse, unescapeText } from './parse.ts';
import type { Component, Position, Property } from './parse.ts';
import { Budget, instances, LimitError, parseRule } from './rrule.ts';
import type { Rule } from './rrule.ts';
import { RULES, SEVERITIES } from './rules.ts';
import type { Finding, Report, Severity } from './rules.ts';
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
const WORK_LIMIT = 70_000_000;
const MAX_MESSAGE = 1000;
// Costs in units of roughly 0.1 microseconds.
const PROPERTY_COST = 30;
const EVENT_COST = 100;
const OCCURRENCE_COST = 100;
const DATE_COST = 60;
const ZONE_COST = 2000;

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
  /** The end by IANA data, if it differs from endUtc. */
  ianaEndUtc?: number;
  /** Where the end is written, and the zone that decides it. */
  endFrom?: { at: Position; zones?: Zones | undefined; uncovered?: true };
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
  const omitted = { count: 0, worst: 'info' as Severity };
  const report: Report = (rule, { line, column }, message, level) => {
    const severity = level ?? RULES[rule].severity;
    if (findings.length < MAX_FINDINGS) {
      const text = message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}...` : message;
      findings.push({ rule, severity, message: text, line, column });
    } else {
      omitted.count++;
      if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(omitted.worst))
        omitted.worst = severity;
    }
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

  // Every loop over the content of the file spends from this one budget.
  const budget = new Budget(WORK_LIMIT);
  try {
    for (const root of parse(bytes, report, budget)) {
      if (root.name === 'VCALENDAR') checkCalendar(root, events, { options, budget, report });
      else report('structure', root, `${root.name} is outside BEGIN:VCALENDAR.`);
    }
  } catch (error) {
    if (!(error instanceof LimitError)) throw error;
    findings.push({
      rule: 'not-evaluated',
      severity: 'error',
      message: `Not checked from here on: ${error.message}.`,
      ...(error.at ?? { line: 1, column: 1 }),
    });
  }
  if (omitted.count > 0)
    findings.push({
      rule: 'not-evaluated',
      severity: omitted.worst,
      message: `${omitted.count} more findings are not listed.`,
      line: 1,
      column: 1,
    });
  findings.sort((a, b) => a.line - b.line || a.column - b.column);
  return { findings, events };
}

function checkCalendar(
  calendar: Component,
  reports: EventReport[],
  { options, budget, report }: Omit<Context, 'zones'>,
): void {
  requireOnce(calendar, ['VERSION', 'PRODID'], [], report);

  const definitions = new Map<string, EmbeddedZone>();
  for (const component of calendar.children) {
    if (component.name !== 'VTIMEZONE') continue;
    const zone = embeddedZone(component, budget, report);
    if (zone && definitions.has(zone.name))
      report('duplicate-property', component, `TZID ${zone.name} is defined more than once.`);
    else if (zone) definitions.set(zone.name, zone);
  }
  const ctx: Context = { options, budget, report, zones: zoneTable(definitions, budget, report) };

  // Events by UID, with the changed occurrences of a series kept beside it.
  const byUid = new Map<string, { all: Component[]; master?: Component; changes: Component[] }>();
  const hasMethod = first(calendar, 'METHOD') !== undefined;
  const components = calendar.children.filter((c) => c.name === 'VEVENT');
  for (const event of components) {
    budget.spend(EVENT_COST + event.properties.length * PROPERTY_COST);
    checkEventProperties(event, hasMethod, report);
    const uid = first(event, 'UID')?.value.trim() ?? '';
    const group = byUid.get(uid) ?? { all: [], changes: [] };
    byUid.set(uid, group);
    group.all.push(event);
    if (first(event, 'RECURRENCE-ID')) group.changes.push(event);
    else group.master ??= event;
  }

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
      if (error instanceof LimitError) error.at ??= { line: event.line, column: event.column };
      throw error;
    }
  }

  // The span in which each definition is used, collected in one pass.
  const used = new Map<EmbeddedZone, { from: number; to: number }>();
  for (const { occurrences } of reports) {
    budget.spend(occurrences.length);
    for (const { utc, from } of occurrences) {
      const zone = from.zones?.file;
      if (!zone || utc === undefined) continue;
      const span = used.get(zone);
      if (!span) used.set(zone, { from: utc, to: utc });
      else if (utc < span.from) span.from = utc;
      else if (utc > span.to) span.to = utc;
    }
  }
  for (const [zone, { from, to }] of used) checkOffsetChain(zone, from, to, report);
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

function checkEventProperties(event: Component, hasMethod: boolean, report: Report): void {
  // DTSTART may be left out only when the calendar has a METHOD (RFC 5545 3.6.1).
  const start = hasMethod ? [] : ['DTSTART'];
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

function zoneTable(
  definitions: Map<string, EmbeddedZone>,
  budget: Budget,
  report: Report,
): Context['zones'] {
  const cache = new Map<string, Zones>();
  const folded = new Map([...definitions].map(([name, zone]) => [name.toLowerCase(), zone]));
  return (tzid, at) => {
    let zones = cache.get(tzid);
    if (zones) return zones;
    budget.spend(ZONE_COST);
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
  let mismatched = false;
  for (const item of property.value.split(',')) {
    ctx.budget.spend(DATE_COST);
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
    // One finding per property, however many values it has.
    const mismatch =
      value.isDate !== (declared === 'DATE') ||
      (tzid !== undefined && (value.isUtc || value.isDate));
    if (mismatch && !mismatched && value.isDate !== (declared === 'DATE'))
      report(
        'invalid-value',
        at,
        value.isDate
          ? `${property.name} is a date, so it needs VALUE=DATE.`
          : `${property.name} has VALUE=DATE but "${text}" is a date-time.`,
      );
    if (mismatch && !mismatched && tzid !== undefined && (value.isUtc || value.isDate))
      report(
        'tzid-on-utc',
        property,
        `${property.name} has TZID=${tzid}, but "${text}" is ${value.isUtc ? 'UTC' : 'a date'}.`,
      );
    mismatched ||= mismatch;
    const moment: Moment = { value, timing: 'floating', at, ...(period && { period }) };
    if (value.isDate) moment.timing = 'date';
    else if (value.isUtc) moment.timing = 'utc';
    else if (tzid !== undefined) {
      moment.zones = ctx.zones(tzid, property);
      moment.timing = moment.zones.file || moment.zones.iana ? 'zoned' : 'unresolved';
    }
    moments.push(moment);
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
    ctx.budget.spend(2 * OCCURRENCE_COST);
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
  if (series.text !== undefined) checkFixedOffset(occurrences, start, ctx);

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
  located: Located | undefined,
  from: Moment,
) => Pick<Occurrence, 'endWall' | 'endUtc' | 'ianaEndUtc' | 'endFrom'>;

/**
 * Exact lengths are added to the instant, nominal days to the calendar (RFC 5545 3.8.5.3). The end
 * by IANA data is worked out on its own, because it can be wrong when the start is right.
 */
const nominal =
  (
    days: number,
    exact: number,
    endFrom: NonNullable<Occurrence['endFrom']>,
    exactByIana = exact,
  ): Length =>
  (wall, located, from) => {
    if (!located) return { endWall: wall + days * DAY + exact };
    const day = days === 0 ? located : (locate(wall + days * DAY, from) ?? located);
    const endUtc = day.utc + exact;
    const ianaEndUtc = (day.iana ?? day).utc + exactByIana;
    const zone = from.zones?.file ?? from.zones?.iana ?? UTC;
    return {
      endUtc,
      endWall: endUtc + zone.offsetAt(endUtc),
      ...(ianaEndUtc !== endUtc && {
        ianaEndUtc,
        endFrom: { ...endFrom, zones: endFrom.zones ?? from.zones },
      }),
    };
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
    if (b && end.zones) {
      const { tzid } = end.zones;
      const { kind, utc } = b.iana ?? b;
      if (b.uncovered && end.zones !== start.zones)
        report(
          'vtimezone-uncovered',
          end.at,
          `DTEND ${show(end)} is before the first onset in the VTIMEZONE for ${tzid}.`,
        );
      if (kind === 'gap')
        report(
          'time-in-gap',
          end.at,
          `DTEND ${show(end)} does not exist in ${tzid}, because clocks skip it.`,
        );
      if (kind === 'overlap')
        report(
          'time-ambiguous',
          end.at,
          `DTEND ${show(end)} happens twice in ${tzid}. RFC 5545 means the first, ${formatIso(utc)}.`,
        );
    }
    const endFrom = {
      at: end.at,
      zones: end.zones,
      ...(b?.uncovered && { uncovered: true as const }),
    };
    if (start.timing === 'date') return nominal(length / DAY, 0, endFrom);
    const byIana = a && b ? (b.iana ?? b).utc - (a.iana ?? a).utc : length;
    return nominal(0, length, endFrom, byIana);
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
    return nominal(duration.days, duration.exact, { at: property.valueAt });
  }
  return start.timing === 'date' ? nominal(1, 0, { at: start.at }) : undefined;
}

function periodLength(moment: Moment, ctx: Context): Length | undefined {
  const duration = parseDuration(moment.period!);
  if (duration) return nominal(duration.days, duration.exact, { at: moment.at });
  const end = parseDateValue(moment.period!);
  if (end && end.isUtc === moment.value.isUtc && !end.isDate) {
    const at = { ...moment, value: end };
    const [a, b] = [locate(moment.value.wall, moment), locate(end.wall, at)];
    if (!a || !b) return nominal(0, end.wall - moment.value.wall, { at: moment.at });
    const byIana = (b.iana ?? b).utc - (a.iana ?? a).utc;
    return nominal(0, b.utc - a.utc, { at: moment.at }, byIana);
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

  if (!rule.count && !rule.until)
    report('unbounded-recurrence', property, 'RRULE has neither COUNT nor UNTIL.');

  const { until } = rule;
  const allowed = untilTest(until, start);
  const startsInTime = allowed(start.value.wall);
  if (!startsInTime)
    report('until-before-start', property.valueAt, `UNTIL is before DTSTART ${show(start)}.`);

  // Skipped hours can put a later reading at an earlier instant, so do not stop at the first
  // occurrence that UNTIL excludes.
  const last = until ? until.wall + 2 * DAY : Infinity;
  let count = 1;
  let latest = start.value.wall;
  let isFirst = true;
  let dropped: number | undefined;
  let stoppedAt: number | undefined;
  for (const wall of instances(rule, start.value, Math.min(end, last), budget)) {
    if (isFirst && wall !== start.value.wall && startsInTime)
      report(
        'dtstart-not-in-rule',
        start.at,
        `DTSTART ${show(start)} does not match ${text}. The first date that does is ${formatDate(wall)}.`,
      );
    isFirst = false;
    if (wall === start.value.wall) continue;
    if (count === rule.count) break;
    if (!allowed(wall)) {
      dropped ??= wall;
      continue;
    }
    if (count >= options.maxOccurrences) {
      report(
        'not-evaluated',
        property,
        `Only the first ${count} occurrences were checked (before ${formatDate(wall)}). Use --max-occurrences to raise the limit.`,
      );
      stoppedAt = wall;
      break;
    }
    count++;
    latest = wall;
    add(wall);
  }
  if (isFirst && startsInTime)
    report(
      'dtstart-not-in-rule',
      start.at,
      `${text} generates no occurrence up to ${formatDate(Math.min(end, last))}.`,
    );
  if (until && dropped !== undefined && startsInTime)
    checkUntilDate(until, latest, dropped, start, property, report);
  checkShortMonths(rule, start.value.wall, latest, property, ctx);

  if (stoppedAt === undefined && count !== rule.count && !(until && last <= end)) stoppedAt = end;
  return { text, complete: stoppedAt === undefined, ...(stoppedAt !== undefined && { stoppedAt }) };
}

/** Reports an UNTIL that cuts off an occurrence on the very date it seems to name. */
function checkUntilDate(
  until: DateValue,
  latest: number,
  dropped: number,
  start: Moment,
  at: Property,
  report: Report,
): void {
  if (until.isDate) return;
  // An UNTIL that equals an occurrence was computed from it, and ends the series on purpose.
  const latestAt = until.isUtc ? (locate(latest, start)?.utc ?? latest) : latest;
  if (latestAt === until.wall) return;
  const zone = until.isUtc ? (start.zones?.file ?? start.zones?.iana) : undefined;
  const local = until.wall + (zone?.offsetAt(until.wall) ?? 0);
  const day = formatDate(dropped);
  if (day === formatDate(local))
    report(
      'until-drops-last-day',
      at.valueAt,
      `UNTIL is ${formatWall(local)}${zone ? ' in the zone of the event' : ''}, earlier than the occurrence at ${formatWall(dropped)} on the same day, which is left out.`,
    );
  else if (until.isUtc && until.wall % DAY === 0 && day === formatDate(until.wall))
    report(
      'until-drops-last-day',
      at.valueAt,
      `UNTIL names ${day} at midnight UTC, which is ${formatWall(local)} in the zone of the event. The occurrence at ${formatWall(dropped)} is left out.`,
    );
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

/** Reports months between the first and the last occurrence that lack the day of the rule. */
function checkShortMonths(
  rule: Rule,
  start: number,
  last: number,
  at: Property,
  { budget, report }: Context,
): void {
  const { freq, interval, byMonth, byMonthDay } = rule;
  if (freq !== 'MONTHLY' && freq !== 'YEARLY') return;
  if (rule.byDay || rule.byWeekNo || rule.byYearDay || rule.bySetPos) return;
  const startDate = new Date(start);
  const days = byMonthDay ?? [startDate.getUTCDate()];
  const day = Math.min(...days);
  if (day < 29) return; // Negative days exist in every month.

  /** Months counted from year 0. */
  const monthOf = (d: Date) => d.getUTCFullYear() * 12 + d.getUTCMonth();
  const from = monthOf(startDate);
  const to = monthOf(new Date(last));
  const inYear =
    byMonth?.map((m) => m - 1).sort((a, b) => a - b) ??
    (byMonthDay ? Array.from({ length: 12 }, (_, m) => m) : [startDate.getUTCMonth()]);
  const missing: string[] = [];
  const examine = (month: number) => {
    budget.spend(1);
    const [y, m] = [Math.floor(month / 12), (month % 12) + 1];
    if (month <= from || month >= to || (byMonth && !byMonth.includes(m))) return;
    if ((wallOf(y, m + 1, 1) - wallOf(y, m, 1)) / DAY < day)
      missing.push(formatDate(wallOf(y, m, 1)).slice(0, 7));
  };
  if (freq === 'MONTHLY') for (let m = from; m < to; m += interval) examine(m);
  else
    for (let y = startDate.getUTCFullYear(); y * 12 <= to; y += interval)
      for (const m of inYear) examine(y * 12 + m);
  if (missing.length === 0) return;
  const more = missing.length - 3;
  const names =
    missing.slice(0, 3).join(', ') +
    (more > 0 ? ` and ${more} more month${more > 1 ? 's' : ''}` : '');
  report(
    'short-month-skip',
    at,
    `Day ${day} does not exist in ${names}, so the series skips ${missing.length === 1 ? 'it' : 'them'}.`,
  );
}

/** Zones without DST, by any of their IANA names. */
const FIXED = /^(Etc\/.+|UTC|UCT|GMT|GMT[+-]?0|Universal|Zulu|Greenwich|EST|MST|HST)$/i;
/** Places whose clocks change on different dates, to find a local time that moves. */
const DST_PLACES = ['America/New_York', 'Europe/Berlin', 'Australia/Sydney', 'America/Santiago'];

/** Reports a series at a fixed UTC offset if a DST change falls between two of its occurrences. */
function checkFixedOffset(occurrences: Occurrence[], start: Moment, ctx: Context): void {
  if (start.timing !== 'utc' && !(start.timing === 'zoned' && FIXED.test(start.zones!.tzid)))
    return;
  const series = occurrences.filter((o) => o.from === start && o.utc !== undefined);
  const [one] = series;
  // A definition in the file may give such a name DST after all.
  if (!one || series.some((o) => o.offset !== one.offset)) return;
  for (const place of DST_PLACES) {
    const zone = ianaZone(place)!;
    ctx.budget.spend(series.length * 30);
    const before = zone.offsetAt(one.utc!);
    // Compare the same time of day, as BYHOUR may give the series several.
    const other = series.find(
      (o) => (o.utc! - one.utc!) % DAY === 0 && zone.offsetAt(o.utc!) !== before,
    );
    if (!other) continue;
    const [a, b] = [one, other].map((o) => formatWall(o.utc! + zone.offsetAt(o.utc!)));
    const name = start.timing === 'utc' ? 'UTC' : start.zones!.tzid;
    ctx.report(
      'utc-recurrence',
      start.at,
      `The event repeats at ${formatWall(one.wall).slice(11)} ${name}. In ${place.split('/')[1]!.replace('_', ' ')} that is ${a!.slice(11)} on ${a!.slice(0, 10)} but ${b!.slice(11)} on ${b!.slice(0, 10)}.`,
    );
    return;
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

  // The series was not followed past this point. Times in another form can be off by the UTC offset.
  const unknown = (m: Moment) =>
    m.value.wall >= lastChecked - (m.zones === start.zones && m.timing === start.timing ? 0 : DAY);

  const excluded = new Set<string>();
  for (const moment of exdates) {
    const key = match(moment);
    if (found.has(key)) excluded.add(key);
    else if (unknown(moment))
      report(
        'not-evaluated',
        moment.at,
        `EXDATE ${show(moment)} is past the last occurrence that was checked.`,
      );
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
      if (unknown(id))
        report(
          'not-evaluated',
          id.at,
          `RECURRENCE-ID ${show(id)} is past the last occurrence that was checked.`,
        );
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
  reportEnds(all, report);
}

/** The end is reported only where it is off by something other than the start. */
function reportEnds(all: Occurrence[], report: Report): void {
  const byZone = new Map<Zones, Occurrence[]>();
  for (const o of all) {
    if (o.ianaEndUtc === undefined || !o.endFrom?.zones || o.uncovered || o.endFrom.uncovered)
      continue;
    if (o.ianaEndUtc - o.endUtc! === (o.iana ? o.iana.utc - o.utc! : 0)) continue;
    const group = byZone.get(o.endFrom.zones);
    if (group) group.push(o);
    else byZone.set(o.endFrom.zones, [o]);
  }
  for (const [zones, occurrences] of byZone) {
    const { wall, endUtc, ianaEndUtc, endFrom } = occurrences[0]!;
    const shift = ianaEndUtc! - endUtc!;
    const line = zones.file?.component.line;
    report(
      'vtimezone-drift',
      endFrom!.at,
      `${share(occurrences.length, all.length)}: the VTIMEZONE${line ? ` on line ${line}` : ''} disagrees with IANA about the end of the event. ` +
        `For the start on ${formatWall(wall)}, the file gives ${formatIso(endUtc!)}, IANA gives ${formatIso(ianaEndUtc!)}. ` +
        `Clients that use IANA data show the end ${formatSpan(shift)} ${shift > 0 ? 'later' : 'earlier'}.`,
    );
  }
}

const share = (n: number, total: number) =>
  total === 1 ? 'The event' : `${n} of ${total} occurrences`;

function reportZone(
  occurrences: Occurrence[],
  total: number,
  zones: Zones,
  at: Position,
  report: Report,
): void {
  const { tzid } = zones;

  const drifting = occurrences.filter(drifts);
  if (drifting[0]) {
    const { wall, utc, iana } = drifting[0];
    const shift = iana!.utc - utc!;
    const line = zones.file?.component.line;
    report(
      'vtimezone-drift',
      at,
      `${share(drifting.length, total)}: the VTIMEZONE${line ? ` on line ${line}` : ''} disagrees with IANA. First on ${formatWall(wall)}: ` +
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
      `${share(uncovered.length, total)}: ${formatWall(uncovered[0].wall)} is before the first onset in the VTIMEZONE.${guess}`,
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
      `${share(gaps.length, total)}: ${formatWall(gaps[0].wall)} does not exist in ${tzid}, because clocks skip it. RFC 5545 reads it as ${shown}.`,
    );
  }
  const repeats = occurrences.filter((o) => kindOf(o) === 'overlap');
  if (repeats[0])
    report(
      'time-ambiguous',
      at,
      `${share(repeats.length, total)}: ${formatWall(repeats[0].wall)} happens twice in ${tzid}. RFC 5545 means the first, ${formatIso((repeats[0].iana ?? repeats[0]).utc!)}.`,
    );
}

function checkDuplicates(events: Component[], ctx: Context): void {
  const seen = new Map<string, Component>();
  for (const event of events) {
    ctx.budget.spend(EVENT_COST);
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
