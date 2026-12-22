import { DAY, HOUR, MINUTE, parseDateValue, SECOND, wallOf, weekday, WEEKDAYS } from './time.ts';
import type { DateValue } from './time.ts';

export type Freq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export interface ByDay {
  /** 0 means every such weekday; otherwise the nth, counted from the end when negative. */
  n: number;
  day: number;
}

export interface Rule {
  freq: Freq;
  interval: number;
  count?: number;
  until?: DateValue;
  wkst: number;
  byMonth?: number[];
  byWeekNo?: number[];
  byYearDay?: number[];
  byMonthDay?: number[];
  byDay?: ByDay[];
  byHour?: number[];
  byMinute?: number[];
  bySecond?: number[];
  bySetPos?: number[];
}

export interface ParsedRule {
  rule?: Rule;
  /** The rule breaks RFC 5545. */
  errors: string[];
  /** The rule is valid, but this tool does not expand it. */
  unsupported?: string;
  until?: DateValue;
}

/** Bounds total work, so that a hostile file cannot keep the tool busy. */
export class Budget {
  left: number;
  constructor(left: number) {
    this.left = left;
  }
  spend(n: number): void {
    this.left -= n;
    if (this.left < 0)
      throw new LimitError(
        'the work limit for one file was reached. Use a smaller --years or --max-occurrences, or split the file',
      );
  }
}

export class LimitError extends Error {
  /** Where in the file the work stopped, if that is known. */
  at?: { line: number; column: number };
}

const LISTS = {
  BYMONTH: ['byMonth', 1, 12, false],
  BYWEEKNO: ['byWeekNo', 1, 53, true],
  BYYEARDAY: ['byYearDay', 1, 366, true],
  BYMONTHDAY: ['byMonthDay', 1, 31, true],
  BYHOUR: ['byHour', 0, 23, false],
  BYMINUTE: ['byMinute', 0, 59, false],
  BYSECOND: ['bySecond', 0, 60, false],
  BYSETPOS: ['bySetPos', 1, 366, true],
} as const;

const MAX_TIMES_PER_DAY = 1440;
/** The unit of the budget is roughly 0.1 microseconds. */
const DAY_COST = { DAILY: 3, WEEKLY: 3, MONTHLY: 3, YEARLY: 6 };

export function parseRule(text: string): ParsedRule {
  const errors: string[] = [];
  const parts = new Map<string, string>();
  for (const part of text.split(';')) {
    const eq = part.indexOf('=');
    const name = part.slice(0, Math.max(eq, 0)).toUpperCase();
    const value = part.slice(eq + 1).toUpperCase();
    if (eq < 1 || !value) errors.push(`"${part}" is not a NAME=VALUE part`);
    else if (parts.has(name)) errors.push(`${name} is given more than once`);
    else parts.set(name, value);
  }

  const rule: Rule = { freq: 'DAILY', interval: 1, wkst: 1 };
  let unsupported: string | undefined;
  for (const [name, value] of parts) {
    if (name === 'FREQ') {
      if (/^(DAILY|WEEKLY|MONTHLY|YEARLY)$/.test(value)) rule.freq = value as Freq;
      else if (/^(HOURLY|MINUTELY|SECONDLY)$/.test(value))
        unsupported = `FREQ=${value} is not supported`;
      else errors.push(`"${value}" is not a frequency`);
    } else if (name === 'INTERVAL' || name === 'COUNT') {
      const n = /^\d{1,9}$/.test(value) ? Number(value) : 0;
      if (n < 1) errors.push(`${name} must be a positive whole number`);
      else rule[name === 'COUNT' ? 'count' : 'interval'] = n;
    } else if (name === 'UNTIL') {
      const until = parseDateValue(value);
      if (until) rule.until = until;
      else errors.push(`UNTIL "${value}" is not a date or date-time`);
    } else if (name === 'WKST') {
      const day = (WEEKDAYS as readonly string[]).indexOf(value);
      if (day < 0) errors.push(`WKST "${value}" is not a weekday`);
      else rule.wkst = day;
    } else if (name === 'BYDAY') {
      const days = value.split(',').map(parseByDay);
      if (days.includes(undefined)) errors.push(`BYDAY "${value}" is not a list of weekdays`);
      else rule.byDay = [...new Map((days as ByDay[]).map((d) => [`${d.n} ${d.day}`, d])).values()];
    } else if (name in LISTS) {
      const [key, min, max, signed] = LISTS[name as keyof typeof LISTS];
      const list = value.split(',').map((item) => {
        const n = /^[+-]?\d{1,3}$/.test(item) ? Number(item) : NaN;
        const size = signed ? Math.abs(n) : n;
        return size >= min && size <= max && (signed || /^\d/.test(item)) ? n : NaN;
      });
      if (list.some(Number.isNaN))
        errors.push(`${name} "${value}" has a value outside ${min} to ${max}`);
      else rule[key] = [...new Set(list)];
    } else if (name === 'RSCALE' || name === 'SKIP') {
      unsupported = `${name} (RFC 7529) is not supported`;
    } else errors.push(`"${name}" is not a recurrence rule part`);
  }

  const { freq } = rule;
  if (!parts.has('FREQ')) errors.push('FREQ is missing');
  if (parts.has('COUNT') && parts.has('UNTIL'))
    errors.push('COUNT and UNTIL must not be used together');
  if (!unsupported && errors.length === 0) {
    if (rule.byWeekNo && freq !== 'YEARLY') errors.push('BYWEEKNO is only allowed with YEARLY');
    if (rule.byYearDay && freq !== 'YEARLY') errors.push(`BYYEARDAY is not allowed with ${freq}`);
    if (rule.byMonthDay && freq === 'WEEKLY') errors.push('BYMONTHDAY is not allowed with WEEKLY');
    if (rule.byDay?.some((d) => d.n !== 0)) {
      if (freq === 'DAILY' || freq === 'WEEKLY')
        errors.push(`BYDAY must not have a number with ${freq}`);
      else if (rule.byWeekNo) errors.push('BYDAY must not have a number together with BYWEEKNO');
    }
    if (rule.bySetPos && ![...parts.keys()].some((k) => k.startsWith('BY') && k !== 'BYSETPOS'))
      errors.push('BYSETPOS needs another BY part');
    const times =
      (rule.byHour?.length ?? 1) * (rule.byMinute?.length ?? 1) * (rule.bySecond?.length ?? 1);
    if (times > MAX_TIMES_PER_DAY)
      unsupported = `more than ${MAX_TIMES_PER_DAY} times a day are not supported`;
  }

  const result: ParsedRule = { errors };
  if (rule.until) result.until = rule.until;
  if (unsupported) result.unsupported = unsupported;
  else if (errors.length === 0) result.rule = rule;
  return result;
}

function parseByDay(text: string): ByDay | undefined {
  const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(text);
  if (!m) return undefined;
  const n = Number(m[1] ?? 0);
  if (m[1] !== undefined && (n === 0 || Math.abs(n) > 53)) return undefined;
  return { n, day: (WEEKDAYS as readonly string[]).indexOf(m[2]!) };
}

/** Matches a 1-based position against a list that may count from the end. */
const inList = (list: number[], position: number, size: number) =>
  list.includes(position) || list.includes(position - size - 1);

/**
 * Yields the clock readings a rule generates, in order, from DTSTART up to `end` inclusive. COUNT and
 * UNTIL are left to the caller, as is DTSTART itself when the rule does not generate it.
 *
 * Dates that do not exist (30 February) are never produced. Readings that a time zone skips are:
 * RFC 5545 erratum 4271 says they are resolved like any other DATE-TIME, not dropped.
 */
export function* instances(
  rule: Rule,
  start: DateValue,
  end: number,
  budget: Budget,
): Generator<number> {
  const startDay = Math.floor(start.wall / DAY) * DAY;
  const startDate = new Date(startDay);
  let startYear = startDate.getUTCFullYear();
  if (rule.freq === 'YEARLY' && rule.byWeekNo) {
    // Early January can belong to the last week of the year before, late December to week 1.
    if (startDay < weekOne(startYear, rule.wkst)) startYear--;
    else if (startDay >= weekOne(startYear + 1, rule.wkst)) startYear++;
  }
  const startMonth = startDate.getUTCMonth();
  const times = timesOfDay(rule, start);
  const step = rule.interval;
  // Every day examined is compared with the lists of the rule, so long lists cost more.
  const lists = [rule.byDay, rule.byMonthDay, rule.byYearDay, rule.byWeekNo];
  const listed = lists.reduce((n, list) => n + (list?.length ?? 0), 0);
  const periodCost = Math.ceil(DAY_COST[rule.freq] * daysExamined(rule) * (1 + listed / 16));
  budget.spend(10 + times.length);

  for (let k = 0; ; k++) {
    let first: number;
    let days: number[];
    if (rule.freq === 'DAILY') {
      first = startDay + k * step * DAY;
      days = [first].filter((day) => limitsAllow(rule, day));
    } else if (rule.freq === 'WEEKLY') {
      first = weekStart(startDay, rule.wkst) + k * step * 7 * DAY;
      const wanted = rule.byDay?.map((d) => d.day) ?? [weekday(startDay)];
      days = range(first, 7).filter(
        (day) =>
          wanted.includes(weekday(day)) &&
          (!rule.byMonth || rule.byMonth.includes(new Date(day).getUTCMonth() + 1)),
      );
    } else if (rule.freq === 'MONTHLY') {
      const month = startYear * 12 + startMonth + k * step;
      first = wallOf(Math.floor(month / 12), (month % 12) + 1, 1);
      if (rule.byMonth && !rule.byMonth.includes((month % 12) + 1)) days = [];
      else days = monthDays(rule, first, startDate.getUTCDate());
    } else {
      const year = startYear + k * step;
      first = wallOf(year, 1, 1);
      if (year <= 9999) days = yearDays(rule, year, startDate);
      else days = [];
    }
    // A numbered week can begin up to three days before its year does.
    if (first - 3 * DAY > end || first > MAX_WALL) return;

    budget.spend(periodCost + days.length * times.length);
    let set = days.flatMap((day) => times.map((time) => day + time));
    if (rule.bySetPos) {
      const { length } = set;
      const wanted = new Set(rule.bySetPos.map((n) => (n > 0 ? n - 1 : length + n)));
      set = set.filter((_, i) => wanted.has(i));
    }
    for (const wall of set) {
      if (wall > end) return;
      if (wall >= start.wall) yield wall;
    }
  }
}

/** The most days that are examined to expand one period. */
function daysExamined({ freq, byMonth, byDay, byMonthDay, byYearDay, byWeekNo }: Rule): number {
  if (freq !== 'YEARLY') return { DAILY: 1, WEEKLY: 7, MONTHLY: 31 }[freq];
  if (byWeekNo) return 371;
  if (byMonth) return 31 * byMonth.length;
  return byDay || byMonthDay || byYearDay ? 366 : 31;
}

const MAX_WALL = wallOf(9999, 12, 31);

const range = (first: number, days: number) =>
  Array.from({ length: days }, (_, i) => first + i * DAY);

const weekStart = (day: number, wkst: number) => day - ((weekday(day) - wkst + 7) % 7) * DAY;

function timesOfDay(rule: Rule, start: DateValue): number[] {
  // RFC 5545 3.3.10: BYHOUR, BYMINUTE and BYSECOND are ignored when DTSTART is a DATE.
  if (start.isDate) return [0];
  const d = new Date(start.wall);
  const times = new Set<number>();
  for (const h of rule.byHour ?? [d.getUTCHours()])
    for (const m of rule.byMinute ?? [d.getUTCMinutes()])
      for (const s of rule.bySecond ?? [d.getUTCSeconds()])
        times.add(h * HOUR + m * MINUTE + Math.min(s, 59) * SECOND);
  return [...times].sort((a, b) => a - b);
}

/** BYMONTH, BYMONTHDAY and unnumbered BYDAY used as filters. */
function limitsAllow(rule: Rule, day: number): boolean {
  const d = new Date(day);
  if (rule.byMonth && !rule.byMonth.includes(d.getUTCMonth() + 1)) return false;
  if (rule.byMonthDay && !inList(rule.byMonthDay, d.getUTCDate(), monthLength(day))) return false;
  return !rule.byDay || rule.byDay.some((b) => b.day === d.getUTCDay());
}

const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function monthLength(day: number): number {
  const d = new Date(day);
  const month = d.getUTCMonth();
  return month === 1 ? yearLength(d.getUTCFullYear()) - 337 : MONTH_LENGTHS[month]!;
}

/** Whether a day is one of the BYDAY entries, numbered within a span of days (a month or a year). */
function byDayMatches(byDay: ByDay[], day: number, first: number, length: number): boolean {
  const index = (day - first) / DAY;
  const nth = Math.floor(index / 7) + 1;
  const fromEnd = -Math.floor((length - 1 - index) / 7) - 1;
  return byDay.some((b) => b.day === weekday(day) && (b.n === 0 || b.n === nth || b.n === fromEnd));
}

function monthDays(rule: Rule, first: number, startDayOfMonth: number): number[] {
  const length = monthLength(first);
  const wanted = rule.byMonthDay ?? (rule.byDay ? undefined : [startDayOfMonth]);
  return range(first, length).filter(
    (day, i) =>
      (!wanted || inList(wanted, i + 1, length)) &&
      (!rule.byDay || byDayMatches(rule.byDay, day, first, length)),
  );
}

function yearDays(rule: Rule, year: number, startDate: Date): number[] {
  const { byWeekNo, byYearDay, byDay } = rule;
  let { byMonth, byMonthDay } = rule;
  // Whatever the rule leaves open comes from DTSTART.
  const open = !byYearDay && !byMonthDay && !byDay;
  if (open && !byWeekNo) {
    byMonth ??= [startDate.getUTCMonth() + 1];
    byMonthDay = [startDate.getUTCDate()];
  }
  let days: number[];
  if (byWeekNo) {
    const firstWeek = weekOne(year, rule.wkst);
    const weeks = (weekOne(year + 1, rule.wkst) - firstWeek) / (7 * DAY);
    days = range(firstWeek, weeks * 7).filter(
      (day, i) =>
        inList(byWeekNo, Math.floor(i / 7) + 1, weeks) &&
        (!open || weekday(day) === startDate.getUTCDay()),
    );
  } else if (byMonth) {
    days = [...byMonth]
      .sort((a, b) => a - b)
      .map((month) => wallOf(year, month, 1))
      .flatMap((first) => range(first, monthLength(first)));
  } else {
    days = range(wallOf(year, 1, 1), yearLength(year));
  }
  return days.filter((day) => {
    const d = new Date(day);
    const own = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    if (byMonth && !byMonth.includes(month)) return false;
    if (byYearDay && !inList(byYearDay, (day - wallOf(own, 1, 1)) / DAY + 1, yearLength(own)))
      return false;
    if (byMonthDay && !inList(byMonthDay, d.getUTCDate(), monthLength(day))) return false;
    // Numbers count within the month when BYMONTH is given, otherwise within the year (EID 1913).
    if (!byDay) return true;
    return rule.byMonth
      ? byDayMatches(byDay, day, wallOf(own, month, 1), monthLength(day))
      : byDayMatches(byDay, day, wallOf(own, 1, 1), yearLength(own));
  });
}

const yearLength = (year: number) => (wallOf(year + 1, 1, 1) - wallOf(year, 1, 1)) / DAY;

/** The first day of week 1: the first week with at least four days in the year. */
const weekOne = (year: number, wkst: number) => weekStart(wallOf(year, 1, 4), wkst);
