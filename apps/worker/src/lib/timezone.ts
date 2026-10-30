/**
 * Wall-clock helpers for one IANA time zone, built on Intl.DateTimeFormat (no dependency).
 * Used to pace LinkedIn outreach inside a local send window (ADR 0004), across daylight
 * saving changes.
 */

export interface ZonedParts {
  /** Local calendar date, YYYY-MM-DD. */
  date: string;
  /** Local weekday, 0 = Sunday ... 6 = Saturday. */
  weekday: number;
  /** Local minutes since midnight, 0 ... 1439. */
  minutes: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

function wallClock(ms: number, tz: string): WallClock {
  const parts: Record<string, string> = {};
  for (const p of formatterFor(tz).formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    year: Number(parts["year"]),
    month: Number(parts["month"]),
    day: Number(parts["day"]),
    hour: Number(parts["hour"]) % 24,
    minute: Number(parts["minute"]),
    second: Number(parts["second"]),
    weekday: WEEKDAYS[parts["weekday"] ?? ""] ?? 0,
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local date, weekday and minutes since midnight of an instant in `tz`. */
export function zonedParts(ms: number, tz: string): ZonedParts {
  const w = wallClock(ms, tz);
  return {
    date: `${String(w.year)}-${pad(w.month)}-${pad(w.day)}`,
    weekday: w.weekday,
    minutes: w.hour * 60 + w.minute,
  };
}

/** Offset of `tz` from UTC at an instant, in ms (negative west of Greenwich). */
function offsetAt(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * UTC instant of a local wall time (`date` YYYY-MM-DD plus minutes since midnight) in `tz`.
 * The offset is re-read at the candidate instant, which handles the daylight saving switch.
 * A wall time repeated by a fall-back change maps to its first occurrence; a wall time
 * skipped by a spring-forward change maps to the later candidate (shifted forward).
 */
export function zonedToUtc(date: string, minutes: number, tz: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) + minutes * 60_000;
  const off1 = offsetAt(guess, tz);
  const first = guess - off1;
  const off2 = offsetAt(first, tz);
  if (off2 === off1) return first;
  const second = guess - off2;
  if (offsetAt(second, tz) === off2) return second;
  return Math.max(first, second);
}

export interface WindowMinutes {
  startMinutes: number;
  endMinutes: number;
}

/** Send window of the local day that contains `ms`, as UTC instants. */
export function windowFor(
  ms: number,
  window: WindowMinutes,
  tz: string,
): { date: string; startMs: number; endMs: number } {
  const { date } = zonedParts(ms, tz);
  return {
    date,
    startMs: zonedToUtc(date, window.startMinutes, tz),
    endMs: zonedToUtc(date, window.endMinutes, tz),
  };
}

/** True when `ms` falls on Monday to Friday in `tz`. */
export function isWeekday(ms: number, tz: string): boolean {
  const { weekday } = zonedParts(ms, tz);
  return weekday >= 1 && weekday <= 5;
}

/** True when requests may go out on the local day of `ms`: every day, or Monday to Friday. */
export function isSendDay(ms: number, tz: string, weekends: boolean): boolean {
  return weekends || isWeekday(ms, tz);
}
