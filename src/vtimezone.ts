import { all, first } from './parse.ts';
import type { Component, Property } from './parse.ts';
import type { Budget } from './rrule.ts';
import { instances, parseRule } from './rrule.ts';
import type { Rule } from './rrule.ts';
import type { Report } from './rules.ts';
import { DAY, formatOffset, formatWall, parseDateValue, parseOffset } from './time.ts';
import type { DateValue, Zone } from './time.ts';

interface Observance {
  component: Component;
  start: DateValue;
  from: number;
  to: number;
  rules: Rule[];
  dates: number[];
}

/** Onsets are kept in memory, so they cost more than the days examined to find them. */
const ONSET_COST = 50;
const BLOCK_COST = 100;

interface Onset {
  utc: number;
  from: number;
  to: number;
  observance: Observance;
}

/** A zone as a file's VTIMEZONE defines it. */
export class EmbeddedZone implements Zone {
  readonly name: string;
  readonly component: Component;
  /** The first instant the definition covers. */
  readonly coveredFrom: number;
  readonly #observances: Observance[];
  readonly #budget: Budget;
  #onsets: Onset[] = [];
  #generatedTo = -Infinity;

  constructor(name: string, component: Component, observances: Observance[], budget: Budget) {
    this.name = name;
    this.component = component;
    this.#observances = observances;
    this.#budget = budget;
    let earliest = Infinity;
    for (const { start, dates, from } of observances)
      for (const wall of [start.wall].concat(dates)) earliest = Math.min(earliest, wall - from);
    this.coveredFrom = earliest;
  }

  /** The observance with the last onset at or before the instant (RFC 5545 3.6.5). */
  offsetAt(utc: number): number {
    const onsets = this.onsets(utc);
    let low = 0;
    let high = onsets.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (onsets[middle]!.utc <= utc) low = middle + 1;
      else high = middle;
    }
    // Before the first onset the file defines nothing. What the first onset changed from is the
    // best guess; callers report such times through coveredFrom.
    return low > 0 ? onsets[low - 1]!.to : onsets[0]!.from;
  }

  onsets(to: number): Onset[] {
    if (to > this.#generatedTo) {
      const end = to + 20 * 366 * DAY;
      this.#onsets = this.#observances
        .flatMap((o) => this.#expand(o, end))
        .sort((a, b) => a.utc - b.utc);
      this.#generatedTo = end;
    }
    return this.#onsets;
  }

  #expand(o: Observance, end: number): Onset[] {
    this.#budget.spend(ONSET_COST * (1 + o.dates.length));
    const walls = new Set([o.start.wall, ...o.dates]);
    for (const rule of o.rules) {
      const { until, count = Infinity } = rule;
      this.#budget.spend(ONSET_COST);
      let n = 1;
      for (const wall of instances(rule, o.start, end + DAY, this.#budget)) {
        if (wall === o.start.wall) continue;
        // UNTIL must be UTC here. A local UNTIL is common and compared as local time.
        if (
          until &&
          (until.isUtc ? wall - o.from : wall) > until.wall + (until.isDate ? DAY - 1 : 0)
        )
          break;
        if (++n > count) break;
        this.#budget.spend(ONSET_COST);
        walls.add(wall);
      }
    }
    return [...walls].map((wall) => ({
      utc: wall - o.from,
      from: o.from,
      to: o.to,
      observance: o,
    }));
  }
}

/** Builds a zone from a VTIMEZONE, or reports why that is not possible. */
export function embeddedZone(
  component: Component,
  budget: Budget,
  report: Report,
): EmbeddedZone | undefined {
  const tzid = first(component, 'TZID')?.value.trim();
  if (!tzid) {
    report('vtimezone-invalid', component, 'The VTIMEZONE has no TZID.');
    return undefined;
  }
  const blocks = component.children.filter((c) => c.name === 'STANDARD' || c.name === 'DAYLIGHT');
  if (blocks.length === 0) {
    report('vtimezone-invalid', component, `VTIMEZONE ${tzid} has no STANDARD or DAYLIGHT block.`);
    return undefined;
  }
  const observances: Observance[] = [];
  for (const block of blocks) {
    budget.spend(BLOCK_COST + 10 * block.properties.length);
    const fail = (at: { line: number; column: number }, message: string) => {
      report('vtimezone-invalid', at, `VTIMEZONE ${tzid}: ${message}`);
      return undefined;
    };
    const required = (name: string) => first(block, name);
    const [dtstart, offsetFrom, offsetTo] = [
      required('DTSTART'),
      required('TZOFFSETFROM'),
      required('TZOFFSETTO'),
    ];
    if (!dtstart || !offsetFrom || !offsetTo) {
      const missing = ['DTSTART', 'TZOFFSETFROM', 'TZOFFSETTO'].filter((n) => !first(block, n));
      return fail(block, `${block.name} has no ${missing.join(' or ')}.`);
    }
    const start = parseDateValue(dtstart.value.trim());
    if (!start || start.isDate || start.isUtc)
      return fail(dtstart.valueAt, `DTSTART "${dtstart.value}" is not a local date-time.`);
    const from = parseOffset(offsetFrom.value.trim());
    const to = parseOffset(offsetTo.value.trim());
    if (from === undefined)
      return fail(offsetFrom.valueAt, `"${offsetFrom.value}" is not a UTC offset like -0500.`);
    if (to === undefined)
      return fail(offsetTo.valueAt, `"${offsetTo.value}" is not a UTC offset like -0500.`);

    const rules: Rule[] = [];
    for (const property of all(block, 'RRULE')) {
      const { rule, errors, unsupported } = parseRule(property.value.trim());
      if (!rule) return fail(property.valueAt, `RRULE: ${[...errors, unsupported].join('; ')}.`);
      rules.push(rule);
    }
    const dates = readDates(all(block, 'RDATE'));
    if ('bad' in dates) return fail(dates.bad.valueAt, 'RDATE is not a list of local date-times.');
    const exdate = first(block, 'EXDATE');
    if (exdate) report('not-evaluated', exdate, `VTIMEZONE ${tzid}: EXDATE is ignored.`);
    observances.push({ component: block, start, from, to, rules, dates: dates.walls });
  }
  return new EmbeddedZone(tzid, component, observances, budget);
}

function readDates(properties: Property[]): { walls: number[] } | { bad: Property } {
  const walls: number[] = [];
  for (const property of properties)
    for (const item of property.value.split(',')) {
      const value = parseDateValue(item.trim());
      if (!value || value.isDate || value.isUtc) return { bad: property };
      walls.push(value.wall);
    }
  return { walls };
}

/** Reports onsets up to an instant whose TZOFFSETFROM is not the offset that was in force. */
export function checkOffsetChain(zone: EmbeddedZone, from: number, to: number, report: Report) {
  const onsets = zone.onsets(to);
  const seen = new Set<Component>();
  for (let i = 1; i < onsets.length; i++) {
    const [before, onset] = [onsets[i - 1]!, onsets[i]!];
    const block = onset.observance.component;
    if (onset.utc < from || onset.utc > to || before.to === onset.from || seen.has(block)) continue;
    // Definitions that start several blocks at one placeholder date (Outlook uses 1601) are fine.
    if (before.utc === onset.utc) continue;
    seen.add(block);
    report(
      'vtimezone-offset-chain',
      block,
      `VTIMEZONE ${zone.name}: ${block.name} changes from ${formatOffset(onset.from)} at ` +
        `${formatWall(onset.utc + onset.from)}, but the offset in force before was ${formatOffset(before.to)}.`,
    );
  }
}
