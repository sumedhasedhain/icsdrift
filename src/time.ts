/**
 * Civil time without a library.
 *
 * A "wall" value is a local clock reading stored as the epoch milliseconds that reading would have
 * if it were UTC. It is arithmetic-friendly, but it is not an instant until a zone resolves it.
 */
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface Zone {
  readonly name: string;
  /** Offset from UTC, in milliseconds east, in force at an instant. */
  offsetAt(utc: number): number;
}

export type WallKind = 'ok' | 'gap' | 'overlap';

export interface Resolved {
  utc: number;
  offset: number;
  kind: WallKind;
}

export interface DateValue {
  /** True for a DATE, false for a DATE-TIME. */
  isDate: boolean;
  isUtc: boolean;
  wall: number;
}

/** Largest UTC offset accepted. IANA data stays below 16 hours, including historical local mean time. */
export const MAX_OFFSET = 16 * HOUR;

/** Epoch milliseconds of a civil date. Date.UTC maps years 0-99 to 19xx, so those take a slower way. */
export function wallOf(y: number, month: number, d: number, h = 0, mi = 0, s = 0): number {
  const day = y >= 100 ? Date.UTC(y, month - 1, d) : new Date(0).setUTCFullYear(y, month - 1, d);
  return day + h * HOUR + mi * MINUTE + s * SECOND;
}

export function parseDateValue(text: string): DateValue | undefined {
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?$/.exec(text);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((x) => Number(x ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (y < 1 || h > 23 || mi > 59 || s > 60) return undefined;
  // RFC 5545 3.3.5: without leap-second support, second 60 is read as 59.
  const wall = wallOf(y, mo, d, h, mi, Math.min(s, 59));
  const check = new Date(wall);
  if (check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) return undefined;
  return { isDate: m[4] === undefined, isUtc: m[7] === 'Z', wall };
}

/** RFC 5545 3.3.14: [+-]HHMM[SS]. "-0000" is not allowed. */
export function parseOffset(text: string): number | undefined {
  const m = /^([+-])(\d\d)([0-5]\d)([0-5]\d)?$/.exec(text);
  if (!m) return undefined;
  const size = Number(m[2]) * HOUR + Number(m[3]) * MINUTE + Number(m[4] ?? 0) * SECOND;
  if (size > MAX_OFFSET || (size === 0 && m[1] === '-')) return undefined;
  return m[1] === '-' ? -size : size;
}

export interface Duration {
  /** Weeks and days: nominal, added on the local calendar. */
  days: number;
  /** Hours, minutes and seconds: exact, added to the instant. */
  exact: number;
}

/** RFC 5545 3.3.6. */
export function parseDuration(text: string): Duration | undefined {
  const m =
    /^([+-])?P(?:(\d{1,6})W|(?:(\d{1,6})D)?(T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,8})S)?)?)$/.exec(
      text,
    );
  if (!m || m[4] === 'T' || (m[2] === undefined && m[3] === undefined && m[4] === undefined))
    return undefined;
  const sign = m[1] === '-' ? -1 : 1;
  const n = (i: number) => Number(m[i] ?? 0);
  // "|| 0" keeps a negative zero out of the result.
  return {
    days: sign * (n(2) * 7 + n(3)) || 0,
    exact: sign * (n(5) * HOUR + n(6) * MINUTE + n(7) * SECOND) || 0,
  };
}

export const UTC: Zone = { name: 'UTC', offsetAt: () => 0 };

/**
 * Names that Node's Intl accepts as aliases although they are not in the IANA database. They are
 * ambiguous in real files (IST is India, Israel or Ireland), so they must not pass as IANA names.
 */
const IANA_THREE_LETTER = new Set('CET EET EST GMT HST MET MST PRC ROC ROK UCT UTC WET'.split(' '));

const zones = new Map<string, Zone | undefined>();

/** An IANA zone backed by the runtime's own time zone data, or undefined if the name is not IANA. */
export function ianaZone(tzid: string): Zone | undefined {
  if (!zones.has(tzid)) {
    if (zones.size > 2000) zones.clear();
    zones.set(tzid, createIanaZone(tzid));
  }
  return zones.get(tzid);
}

function createIanaZone(tzid: string): Zone | undefined {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{1,63}$/.test(tzid)) return undefined;
  if (tzid.length === 3 && !IANA_THREE_LETTER.has(tzid.toUpperCase())) return undefined;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
  } catch {
    return undefined;
  }
  const earliest = wallOf(1, 1, 3);
  return {
    name: tzid,
    offsetAt(utc) {
      const at = Math.floor(Math.max(utc, earliest) / SECOND) * SECOND;
      const [mo, d, y, h, mi, s] = format.format(at).match(/\d+/g)!.map(Number) as number[];
      return wallOf(y!, mo!, d!, h, mi, s) - at;
    },
  };
}

/**
 * Turns a clock reading into an instant, following RFC 5545 3.3.5: a reading that occurs twice means
 * the first occurrence; one that never occurs uses the UTC offset in force before the gap.
 */
export function resolveLocal(wall: number, zone: Zone): Resolved {
  // The instant is within MAX_OFFSET of the reading, so any offset that could apply is in force at
  // one of these two probes. ponytail: assumes at most one transition in that 32-hour window, which
  // holds for IANA data; probe every onset in the window if a counterexample turns up.
  const before = zone.offsetAt(wall - MAX_OFFSET);
  const after = zone.offsetAt(wall + MAX_OFFSET);
  const fits = (offset: number) => zone.offsetAt(wall - offset) === offset;
  const beforeFits = fits(before);
  if (before === after) {
    return { utc: wall - before, offset: before, kind: beforeFits ? 'ok' : 'gap' };
  }
  const afterFits = fits(after);
  if (beforeFits && afterFits) return { utc: wall - before, offset: before, kind: 'overlap' };
  if (afterFits) return { utc: wall - after, offset: after, kind: 'ok' };
  return { utc: wall - before, offset: before, kind: beforeFits ? 'ok' : 'gap' };
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** "2026-03-29" */
export function formatDate(wall: number): string {
  const d = new Date(wall);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** "2026-03-29 09:00", with seconds only when they are not zero. */
export function formatWall(wall: number): string {
  const d = new Date(wall);
  const s = d.getUTCSeconds();
  return `${formatDate(wall)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${s ? `:${pad(s)}` : ''}`;
}

/** "+05:45" */
export function formatOffset(offset: number): string {
  const size = Math.abs(offset) / SECOND;
  const s = size % 60;
  return `${offset < 0 ? '-' : '+'}${pad(Math.floor(size / 3600))}:${pad(Math.floor(size / 60) % 60)}${s ? `:${pad(s)}` : ''}`;
}

export function formatIso(utc: number): string {
  return `${formatWall(utc).replace(' ', 'T')}${new Date(utc).getUTCSeconds() ? '' : ':00'}Z`;
}

/** "1 h", "30 min", "1 h 30 min" */
export function formatSpan(ms: number): string {
  const total = Math.abs(ms) / SECOND;
  const parts = [
    [Math.floor(total / 3600), 'h'],
    [Math.floor(total / 60) % 60, 'min'],
    [total % 60, 's'],
  ].filter(([n]) => n);
  return parts.map(([n, unit]) => `${n} ${unit}`).join(' ') || '0 min';
}

export const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export const weekday = (wall: number) => new Date(wall).getUTCDay();
export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
