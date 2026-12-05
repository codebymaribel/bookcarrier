import { afterEach, describe, expect, it } from "vitest";
import { DAY_MS, isDue, latestScheduledAtOrBefore, nextScheduledAfter, parseTimeOfDay } from "./schedule.js";

const utc = (iso: string) => Date.parse(`${iso}Z`);
const noon = parseTimeOfDay("12:00");
const lateEvening = parseTimeOfDay("23:30");

describe("parseTimeOfDay", () => {
  it("reads HH:MM", () => {
    expect(parseTimeOfDay("12:00")).toEqual({ hour: 12, minute: 0 });
    expect(parseTimeOfDay("09:05")).toEqual({ hour: 9, minute: 5 });
    expect(parseTimeOfDay("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(parseTimeOfDay("00:00")).toEqual({ hour: 0, minute: 0 });
  });
  it("DAY_MS is 24 h", () => {
    expect(DAY_MS).toBe(86_400_000);
  });
});

describe("isDue — once per UTC day (R3.2, R3.3, criterion 1)", () => {
  it("due at 12:00 UTC with lastCheckAt yesterday", () => {
    expect(isDue(utc("2026-05-09T12:00:00"), utc("2026-05-10T12:00:00"), noon)).toBe(true);
  });
  it("not due one ms before the time", () => {
    expect(isDue(utc("2026-05-09T12:00:00"), utc("2026-05-10T11:59:59.999"), noon)).toBe(false);
  });
  it("not due at 12:30 once lastCheckAt ≥ 12:00 today", () => {
    expect(isDue(utc("2026-05-10T12:00:00"), utc("2026-05-10T12:30:00"), noon)).toBe(false);
    expect(isDue(utc("2026-05-10T12:00:05"), utc("2026-05-10T23:59:59"), noon)).toBe(false);
  });
});

describe("isDue — catch-up (R3.4, criteria 3 and 4)", () => {
  it("slept 23:00 → 15:00 with lastCheckAt yesterday → due, and once", () => {
    const last = utc("2026-05-09T12:00:00");
    const wake = utc("2026-05-10T15:00:00");
    expect(isDue(last, wake, noon)).toBe(true);
    expect(isDue(wake, wake + 15 * 60_000, noon)).toBe(false);
  });
  it("down at 12:00, started at 13:00 → due; not due when it already ran today", () => {
    expect(isDue(utc("2026-05-09T12:00:00"), utc("2026-05-10T13:00:00"), noon)).toBe(true);
    expect(isDue(utc("2026-05-10T12:00:00"), utc("2026-05-10T13:00:00"), noon)).toBe(false);
  });
  it('"23:30", start at 00:10 UTC, lastCheckAt before 23:30 yesterday → due (across midnight)', () => {
    expect(isDue(utc("2026-05-09T12:00:00"), utc("2026-05-10T00:10:00"), lateEvening)).toBe(true);
    expect(isDue(utc("2026-05-09T23:30:00"), utc("2026-05-10T00:10:00"), lateEvening)).toBe(false);
  });
});

describe("isDue — no state (R4.3, criterion 21)", () => {
  it("time already passed today → due", () => {
    expect(isDue(undefined, utc("2026-05-10T13:00:00"), noon)).toBe(true);
    expect(isDue(undefined, utc("2026-05-10T12:00:00"), noon)).toBe(true);
  });
  it("time not yet passed → not due", () => {
    expect(isDue(undefined, utc("2026-05-10T11:00:00"), noon)).toBe(false);
    expect(isDue(undefined, utc("2026-05-10T00:00:00"), noon)).toBe(false);
  });
  it('"23:30" with no state at 00:10 → not due (waits for today)', () => {
    expect(isDue(undefined, utc("2026-05-10T00:10:00"), lateEvening)).toBe(false);
  });
});

describe("latestScheduledAtOrBefore / nextScheduledAfter (R3.5)", () => {
  it("before the time: latest is yesterday's, next is today's", () => {
    const now = utc("2026-05-10T11:00:00");
    expect(latestScheduledAtOrBefore(now, noon)).toBe(utc("2026-05-09T12:00:00"));
    expect(nextScheduledAfter(now, noon)).toBe(utc("2026-05-10T12:00:00"));
  });
  it("at or after the time: latest is today's, next is tomorrow's", () => {
    for (const now of [utc("2026-05-10T12:00:00"), utc("2026-05-10T18:00:00")]) {
      expect(latestScheduledAtOrBefore(now, noon)).toBe(utc("2026-05-10T12:00:00"));
      expect(nextScheduledAfter(now, noon)).toBe(utc("2026-05-11T12:00:00"));
    }
  });
  it("crosses the UTC midnight and month/year boundaries", () => {
    expect(nextScheduledAfter(utc("2026-05-10T23:45:00"), lateEvening)).toBe(utc("2026-05-11T23:30:00"));
    expect(nextScheduledAfter(utc("2026-12-31T23:45:00"), noon)).toBe(utc("2027-01-01T12:00:00"));
    expect(nextScheduledAfter(utc("2026-05-10T00:00:00"), parseTimeOfDay("00:00"))).toBe(utc("2026-05-11T00:00:00"));
  });
});

describe("independent of the process time zone (R3.1, criterion 1)", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  const instants = [
    "2026-03-07T11:59:00", "2026-03-07T12:00:00", "2026-03-08T12:00:00", "2026-03-09T11:00:00",
    "2026-10-31T12:00:00", "2026-11-01T06:30:00", "2026-11-01T12:00:00", "2026-11-02T12:00:00",
  ];
  const snapshot = () =>
    instants.map((iso) => {
      const now = utc(iso);
      return [
        latestScheduledAtOrBefore(now, noon),
        nextScheduledAfter(now, noon),
        isDue(now - DAY_MS, now, noon),
        isDue(undefined, now, noon),
      ];
    });

  it("gives identical results under New York, Buenos Aires and UTC, across the DST changes", () => {
    process.env.TZ = "UTC";
    const base = snapshot();
    for (const tz of ["America/New_York", "America/Argentina/Buenos_Aires"]) {
      process.env.TZ = tz;
      expect(snapshot()).toEqual(base);
    }
    // fixed epoch values: a UTC day is always DAY_MS, even on 2026-03-08 and 2026-11-01
    expect(nextScheduledAfter(utc("2026-03-08T12:00:00"), noon)).toBe(utc("2026-03-08T12:00:00") + DAY_MS);
    expect(nextScheduledAfter(utc("2026-11-01T12:00:00"), noon)).toBe(utc("2026-11-01T12:00:00") + DAY_MS);
    expect(latestScheduledAtOrBefore(Date.UTC(2026, 10, 1, 12), noon)).toBe(1_793_534_400_000);
  });
});
