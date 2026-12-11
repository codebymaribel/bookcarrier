/**
 * Pure helpers of the `commands` context: how times are shown, how a long reply is split into
 * Telegram messages, and how a label is shortened. No I/O.
 */

const DAY_MS = 86_400_000;

/**
 * `at` as the owner reads it, in `timeZone` (the process zone, i.e. the Mac's, when omitted, R2.6):
 * `today 14:30`, `tomorrow 02:00`, `yesterday 09:00`, otherwise `Dec 14, 09:00`. 24-hour clock. The
 * day is decided in that zone, so a time after local midnight is "tomorrow" even if UTC disagrees.
 */
export function formatWhen(at: number, now: number, timeZone?: string): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
  const days = Math.round((localDay(at, timeZone) - localDay(now, timeZone)) / DAY_MS);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days === -1) return `yesterday ${time}`;
  const date = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(at);
  return `${date}, ${time}`;
}

/** Midnight UTC of the calendar day `at` falls on in `timeZone`: comparable across days. */
function localDay(at: number, timeZone: string | undefined): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}

/**
 * Joins `lines` with newlines into as few messages as possible, each at most `limit` characters,
 * never cutting a line (R3.5). A single line longer than `limit` is truncated so it can still be sent.
 */
export function splitMessages(lines: readonly string[], limit: number): string[] {
  const messages: string[] = [];
  let current: string | undefined;
  for (const raw of lines) {
    const line = truncate(raw, limit);
    if (current === undefined) current = line;
    else if (current.length + 1 + line.length <= limit) current += `\n${line}`;
    else {
      messages.push(current);
      current = line;
    }
  }
  if (current !== undefined) messages.push(current);
  return messages;
}

/** `text` unchanged when it fits in `max` characters; otherwise its first `max − 1` plus `…`. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
