/**
 * Pure UTC time rules for the daily check (design.md, `schedule.ts`). Integer arithmetic on epoch
 * milliseconds only: no `Date` calendar methods, no time zone, no DST (R3.1). No I/O, no timers.
 */

export type TimeOfDay = { hour: number; minute: number };

export const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Parses an `HH:MM` text the config has already validated (R2.1). */
export function parseTimeOfDay(text: string): TimeOfDay {
  const [hour, minute] = text.split(":").map(Number);
  return { hour: hour ?? 0, minute: minute ?? 0 };
}

function startOfUtcDay(now: number): number {
  return now - (((now % DAY_MS) + DAY_MS) % DAY_MS);
}

function todayAt(now: number, time: TimeOfDay): number {
  return startOfUtcDay(now) + (time.hour * 60 + time.minute) * MINUTE_MS;
}

/** The latest scheduled instant that is ≤ `now`. */
export function latestScheduledAtOrBefore(now: number, time: TimeOfDay): number {
  const today = todayAt(now, time);
  return today <= now ? today : today - DAY_MS;
}

/** The first scheduled instant that is > `now`. */
export function nextScheduledAfter(now: number, time: TimeOfDay): number {
  const today = todayAt(now, time);
  return today > now ? today : today + DAY_MS;
}

/**
 * Is a check due? True when no check started since the latest scheduled instant (R3.2–R3.4).
 * With no state, `lastCheckAt` counts as UTC midnight today (R4.3), so a time already passed today is
 * due at once and a time not yet reached waits. `lastCheckAt` is the time a check STARTED (R4.4), so
 * this comparison is itself the once-per-UTC-day guard.
 */
export function isDue(lastCheckAt: number | undefined, now: number, time: TimeOfDay): boolean {
  const effectiveLast = lastCheckAt ?? startOfUtcDay(now);
  return effectiveLast < latestScheduledAtOrBefore(now, time);
}
