import { describe, expect, it } from "vitest";
import { formatWhen, splitMessages, truncate } from "./format.js";

const TZ = "America/Argentina/Buenos_Aires"; // UTC−3, no DST
/** 2026-12-11 14:30 in Buenos Aires = 17:30 UTC. */
const NOW = Date.UTC(2026, 11, 11, 17, 30);
const HOUR = 3_600_000;

describe("formatWhen (R2.6, criterion 14)", () => {
  it("same local day → today HH:MM", () => {
    expect(formatWhen(NOW, NOW, TZ)).toBe("today 14:30");
  });

  it("next local day → tomorrow, previous → yesterday", () => {
    expect(formatWhen(Date.UTC(2026, 11, 12, 5, 0), NOW, TZ)).toBe("tomorrow 02:00");
    expect(formatWhen(Date.UTC(2026, 11, 10, 12, 0), NOW, TZ)).toBe("yesterday 09:00");
  });

  it("further away → month, day and time", () => {
    expect(formatWhen(Date.UTC(2026, 11, 14, 12, 0), NOW, TZ)).toBe("Dec 14, 09:00");
  });

  it("decides the day in the given zone, not in UTC", () => {
    // 23:30 local on Dec 11 is already Dec 12 in UTC.
    expect(formatWhen(NOW + 9 * HOUR, NOW, TZ)).toBe("today 23:30");
    // 01:00 UTC on Dec 11 is still Dec 10 locally.
    expect(formatWhen(Date.UTC(2026, 11, 11, 1, 0), NOW, TZ)).toBe("yesterday 22:00");
  });

  it("uses a 24-hour clock with midnight as 00", () => {
    expect(formatWhen(Date.UTC(2026, 11, 12, 3, 5), NOW, TZ)).toBe("tomorrow 00:05");
  });
});

describe("splitMessages (R3.5, criterion 4)", () => {
  it("joins lines into one message when they fit", () => {
    expect(splitMessages(["a", "b", "c"], 100)).toEqual(["a\nb\nc"]);
  });

  it("keeps every line whole and in order, and no message exceeds the limit", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i} `.padEnd(20, "x"));
    const messages = splitMessages(lines, 50);
    expect(messages.length).toBeGreaterThan(1);
    for (const m of messages) expect(m.length).toBeLessThanOrEqual(50);
    expect(messages.join("\n").split("\n")).toEqual(lines);
  });

  it("a line exactly at the limit fits in its own message", () => {
    const line = "x".repeat(10);
    expect(splitMessages(["a", line], 10)).toEqual(["a", line]);
  });

  it("a single line over the limit is truncated with …", () => {
    const [only] = splitMessages(["y".repeat(15)], 10);
    expect(only).toBe(`${"y".repeat(9)}…`);
  });

  it("no lines → no messages", () => {
    expect(splitMessages([], 10)).toEqual([]);
  });
});

describe("truncate", () => {
  it("leaves a short text unchanged", () => {
    expect(truncate("abc", 60)).toBe("abc");
    expect(truncate("a".repeat(60), 60)).toBe("a".repeat(60));
  });

  it("cuts a longer text to max − 1 characters plus …", () => {
    const out = truncate("t".repeat(61), 60);
    expect(out).toBe(`${"t".repeat(59)}…`);
    expect(out.length).toBe(60);
  });
});
