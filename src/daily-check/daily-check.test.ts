import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadLaunchError, type FicMeta, type MetaCheck, type Pipeline, type Send } from "../fanfic/index.js";
import type { FollowedFic, Follows } from "../follows/index.js";
import { createJsonFileStore, type JsonFileStore, type Logger } from "../shared/index.js";
import { createDailyCheck, WAKE_CAP_MS, type DailyCheck } from "./daily-check.js";
import { messages as dailyCheckMessages } from "./messages.js";
import { DAY_MS } from "./schedule.js";
import {
  emptyDailyCheckState,
  parseDailyCheckState,
  type DailyCheckState,
} from "./state.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 2026-06-10 at hh:mm UTC. */
const at = (hour: number, minute = 0, day = 10): number => Date.UTC(2026, 5, day, hour, minute);

const PAUSE = 1000;
const RETRY = 2 * HOUR;

function fic(id: number, chapters = 5, extra: Partial<FollowedFic> = {}): FollowedFic {
  return {
    workId: String(id),
    url: `https://archiveofourown.org/works/${id}`,
    title: `Fic ${id}`,
    author: "Someone",
    chapters,
    status: "in-progress",
    followedAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function metaOf(f: FicMeta, over: Partial<FicMeta> = {}): MetaCheck {
  return {
    kind: "meta",
    meta: {
      workId: f.workId,
      url: f.url,
      title: f.title,
      author: f.author,
      chapters: f.chapters,
      status: f.status,
      ...over,
    },
  };
}

function memStore(): { store: JsonFileStore<DailyCheckState>; writes: DailyCheckState[]; fail(v: boolean): void } {
  const writes: DailyCheckState[] = [];
  let failing = false;
  return {
    writes,
    fail: (v) => {
      failing = v;
    },
    store: {
      read: async () => ({ state: emptyDailyCheckState() }),
      write: async (s) => {
        if (failing) throw new Error("disk full");
        writes.push(structuredClone(s));
      },
    },
  };
}

type Harness = ReturnType<typeof setup>;

function setup(
  opts: {
    fics?: FollowedFic[];
    initial?: DailyCheckState;
    time?: { hour: number; minute: number };
    pauseMs?: number;
    retryMs?: number;
    store?: JsonFileStore<DailyCheckState>;
    now?: () => number;
  } = {},
) {
  const list = [...(opts.fics ?? [])];
  const mem = memStore();
  const checkMeta = vi.fn<Pipeline["checkMeta"]>(async (ref) => {
    const f = list.find((x) => x.workId === ref.workId);
    return f ? metaOf(f) : { kind: "unusable", reason: "not followed" };
  });
  const deliverUpdate = vi.fn<Pipeline["deliverUpdate"]>(async () => ({ kind: "delivered" }));
  const discardQueued = vi.fn<Pipeline["discardQueued"]>(async () => 0);
  const unfollow = vi.fn<Follows["unfollow"]>(async (workId) => {
    const i = list.findIndex((f) => f.workId === workId);
    if (i < 0) return { kind: "not-followed" };
    const [gone] = list.splice(i, 1);
    return { kind: "unfollowed", title: gone?.title ?? "" };
  });
  const notify = vi.fn<Send>(async () => undefined);
  const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const create = (initial: DailyCheckState = opts.initial ?? emptyDailyCheckState()): DailyCheck =>
    createDailyCheck({
      follows: { list: () => [...list], unfollow },
      pipeline: { checkMeta, deliverUpdate, discardQueued },
      notify,
      store: opts.store ?? mem.store,
      initial,
      time: opts.time ?? { hour: 12, minute: 0 },
      pauseMs: opts.pauseMs ?? PAUSE,
      retryMs: opts.retryMs ?? RETRY,
      logger,
      ...(opts.now ? { now: opts.now } : {}),
    });
  const calls = (): string[] => checkMeta.mock.calls.map(([ref]) => ref.workId);
  return { opts, list, mem, checkMeta, deliverUpdate, discardQueued, unfollow, notify, logger, create, calls };
}

function state(over: Partial<DailyCheckState> = {}): DailyCheckState {
  return { ...emptyDailyCheckState(), ...over };
}

const advance = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(11, 59));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("schedule (R3.2, R3.3, R3.7, criterion 1)", () => {
  it("runs nothing before start()", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(13));
    h.create();
    await advance(HOUR);
    expect(h.checkMeta).not.toHaveBeenCalled();
    expect(h.mem.writes).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts one run when the time is reached and none 30 minutes later", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    const dc = h.create();
    dc.start();
    await advance(30_000);
    expect(h.calls()).toEqual([]);
    await advance(30_000);
    expect(h.calls()).toEqual(["1"]);
    await advance(30 * MIN);
    expect(h.calls()).toEqual(["1"]);
    dc.stop();
  });
});

describe("far-future lastCheckAt (verifier A1)", () => {
  it.each([1e15, at(12) + 2 * DAY_MS])("lastCheckAt %i is corrupt: WARN naming it, checks as if no state", async (bad) => {
    vi.setSystemTime(at(13));
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: bad, gaveUp: { "9": 3 } }) });
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ lastCheckAt: bad }));
    expect(h.calls()).toEqual(["1"]);
    expect(h.mem.writes.at(-1)?.lastCheckAt).toBe(at(13));
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({});
    dc.stop();
  });

  it("a small skew (lastCheckAt a few minutes ahead) is accepted: no warning, state kept", async () => {
    vi.setSystemTime(at(13));
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(13) + 5 * MIN }) });
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(h.calls()).toEqual([]);
    dc.stop();
  });
});

describe("one capped timer (R3.5, R9.2)", () => {
  it("arms exactly one timer, with delay min(next event − now, 15 min)", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(6));
    const dc = h.create();
    dc.start();
    expect(vi.getTimerCount()).toBe(1);
    expect(WAKE_CAP_MS).toBe(15 * MIN);
    expect(dc.nextWakeAt()).toBe(at(6) + WAKE_CAP_MS);
    await advance(WAKE_CAP_MS);
    expect(vi.getTimerCount()).toBe(1);
    expect(dc.nextWakeAt()).toBe(at(6) + 2 * WAKE_CAP_MS);
    dc.stop();
  });

  it("uses the time left when it is below the cap", () => {
    const h = setup({ initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    const dc = h.create();
    dc.start();
    expect(dc.nextWakeAt()).toBe(at(12));
    dc.stop();
  });

  it("a wake-up with nothing due makes no request and does not touch the store", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(3));
    const dc = h.create();
    dc.start();
    await advance(5 * WAKE_CAP_MS);
    expect(h.checkMeta).not.toHaveBeenCalled();
    expect(h.mem.writes).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    dc.stop();
  });

  it("starts the check once after a simulated sleep (the clock jumps, the timer does not fire)", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(6));
    const dc = h.create();
    dc.start();
    vi.setSystemTime(at(16)); // slept 10 h
    expect(h.checkMeta).not.toHaveBeenCalled();
    await advance(WAKE_CAP_MS);
    expect(h.calls()).toEqual(["1"]);
    await advance(HOUR);
    expect(h.calls()).toEqual(["1"]);
    dc.stop();
  });
});

describe("catch-up and first run (R3.4, R4.3, criteria 4 and 21)", () => {
  it("checks at once at start when the time passed and the last check was yesterday", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(13));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    expect(dc.nextWakeAt()).toBe(at(13) + WAKE_CAP_MS);
    dc.stop();
  });

  it("does not check at start when the check already ran today", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12, 0) + 5 }) });
    vi.setSystemTime(at(13));
    const dc = h.create();
    dc.start();
    await advance(HOUR);
    expect(h.checkMeta).not.toHaveBeenCalled();
    dc.stop();
  });

  it("with no state and the time passed, checks at once and the next one waits for the next time", async () => {
    const h = setup({ fics: [fic(1)] });
    vi.setSystemTime(at(13));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    expect(h.mem.writes.at(-1)?.lastCheckAt).toBe(at(13));
    await advance(23 * HOUR - MIN);
    expect(h.calls()).toEqual(["1"]);
    await advance(MIN);
    expect(h.calls()).toEqual(["1", "1"]);
    dc.stop();
  });

  it("with no state and the time not yet reached, waits", async () => {
    const h = setup({ fics: [fic(1)] });
    vi.setSystemTime(at(11));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.checkMeta).not.toHaveBeenCalled();
    expect(h.mem.writes).toEqual([]);
    dc.stop();
  });
});

describe("persistence over a temp-dir store (R4.4, R9.4, criteria 6 and 15)", () => {
  let dir: string;
  beforeEach(async () => {
    vi.useRealTimers();
    dir = await mkdtemp(join(tmpdir(), "bookcarrier-dc-run-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("stores lastCheckAt before the first request; a restart resumes the unfinished list and starts no second check", async () => {
    const path = join(dir, "daily-check.json");
    const store = createJsonFileStore(path, parseDailyCheckState, emptyDailyCheckState);
    const now = () => at(13);
    const h = setup({ fics: [fic(1), fic(2)], store, now, pauseMs: 0 });
    let release: (m: MetaCheck) => void = () => undefined;
    h.checkMeta.mockImplementationOnce(
      () =>
        new Promise<MetaCheck>((resolve) => {
          release = resolve;
        }),
    );
    const first = h.create((await store.read()).state);
    first.start();
    await vi.waitFor(() => expect(h.checkMeta).toHaveBeenCalledTimes(1));
    const onDisk = JSON.parse(await readFile(path, "utf8")) as DailyCheckState;
    expect(onDisk.lastCheckAt).toBe(at(13));
    expect(onDisk.remaining).toEqual(["1", "2"]);

    // "restart": the first process is gone (its in-flight request never finishes the list)
    first.stop();
    release(metaOf(fic(1)));
    const second = h.create((await store.read()).state);
    second.start();
    await vi.waitFor(() => expect(h.calls()).toEqual(["1", "1", "2"]));
    await vi.waitFor(async () => {
      const done = JSON.parse(await readFile(path, "utf8")) as DailyCheckState;
      expect(done.remaining).toEqual([]);
    });
    const done = JSON.parse(await readFile(path, "utf8")) as DailyCheckState;
    expect(done.lastCheckAt).toBe(at(13)); // resumed, not a second check
    expect(done.retryAt).toBeUndefined();
    second.stop();

    // and a third start the same day does nothing
    const third = h.create((await store.read()).state);
    third.start();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.calls()).toEqual(["1", "1", "2"]);
    third.stop();
  });
});

describe("run loop order and pause (R5.1, R5.2, criterion 7)", () => {
  it("asks each fic in the follows' order, pauseMs apart, and does not wait after the last", async () => {
    const h = setup({ fics: [fic(1), fic(2), fic(3)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    await advance(PAUSE - 1);
    expect(h.calls()).toEqual(["1"]);
    await advance(1);
    expect(h.calls()).toEqual(["1", "2"]);
    await advance(PAUSE);
    expect(h.calls()).toEqual(["1", "2", "3"]);
    // after the last: no pause timer, only the wake-up timer
    expect(vi.getTimerCount()).toBe(1);
    expect(dc.nextWakeAt()).toBe(at(12, 1) + 2 * PAUSE + WAKE_CAP_MS);
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });

  it("does not pause after a fic that made no request (in-queue)", async () => {
    const h = setup({ fics: [fic(1), fic(2), fic(3)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    h.checkMeta.mockImplementation(async (ref) =>
      ref.workId === "2" ? { kind: "in-queue" } : metaOf(fic(Number(ref.workId))),
    );
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    await advance(PAUSE); // 1 → pause → 2 (in-queue, no pause) → 3
    expect(h.calls()).toEqual(["1", "2", "3"]);
    dc.stop();
  });

  it("no followed fics: no call, no message, but lastCheckAt is recorded (R3.6)", async () => {
    const h = setup({ initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(13));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.checkMeta).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.mem.writes.at(-1)).toMatchObject({ lastCheckAt: at(13), remaining: [] });
    dc.stop();
  });

  it("writes the remaining list after every fic", async () => {
    const h = setup({ fics: [fic(1), fic(2)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(PAUSE);
    expect(h.mem.writes.map((w) => w.remaining)).toEqual([["1", "2"], ["2"], []]);
    dc.stop();
  });
});

describe("interruption and retries (R9.1, R9.2, R9.6, criterion 14)", () => {
  const all = [fic(1), fic(2), fic(3), fic(4), fic(5)];
  const failures = [
    ["rate-limited", "HTTPErrorFFF 429"],
    ["network", "connection error"],
  ] as const;

  it.each(failures)("a %s failure on fic 2 of 5 stops the check, keeps [2..5] and retries every retryMs", async (failure, detail) => {
    const h = setup({ fics: all, initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    let failing = true;
    h.checkMeta.mockImplementation(async (ref) =>
      ref.workId === "2" && failing
        ? { kind: "failed", failure, detail }
        : metaOf(fic(Number(ref.workId))),
    );
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(PAUSE);
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.mem.writes.at(-1)).toMatchObject({
      remaining: ["2", "3", "4", "5"],
      retryAt: at(12, 1) + PAUSE + RETRY,
    });
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalledTimes(1);

    failing = false;
    await advance(RETRY);
    expect(h.calls()).toEqual(["1", "2", "2"]); // resumed at fic 2, paused after it
    await advance(3 * PAUSE);
    expect(h.calls()).toEqual(["1", "2", "2", "3", "4", "5"]);
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [] });
    expect(h.mem.writes.at(-1)?.retryAt).toBeUndefined();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalledTimes(1);

    // nothing is scheduled any more apart from the capped wake-up
    await advance(10 * HOUR);
    expect(h.calls()).toHaveLength(6);
    dc.stop();
  });

  it("keeps retrying every retryMs while the failure lasts", async () => {
    const h = setup({ fics: all, initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    h.checkMeta.mockResolvedValue({ kind: "failed", failure: "network", detail: "down" });
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    await advance(RETRY);
    expect(h.calls()).toEqual(["1", "1"]);
    await advance(RETRY);
    expect(h.calls()).toEqual(["1", "1", "1"]);
    expect(h.mem.writes.at(-1)?.remaining).toEqual(["1", "2", "3", "4", "5"]);
    dc.stop();
  });

  it("cooling-down stops with retryAt = max(until, now + retryMs), says nothing, logs at info", async () => {
    const h = setup({ fics: all, initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(12, 1));
    h.checkMeta.mockResolvedValueOnce({ kind: "cooling-down", until: at(12, 1) + 5 * HOUR });
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.mem.writes.at(-1)).toMatchObject({
      remaining: ["1", "2", "3", "4", "5"],
      retryAt: at(12, 1) + 5 * HOUR,
    });
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(h.logger.info).toHaveBeenCalled();

    // a cooldown shorter than retryMs still waits retryMs
    h.checkMeta.mockResolvedValueOnce({ kind: "cooling-down", until: at(12, 1) + 5 * HOUR + MIN });
    await advance(5 * HOUR);
    expect(h.checkMeta).toHaveBeenCalledTimes(2);
    expect(h.mem.writes.at(-1)?.retryAt).toBe(at(12, 1) + 5 * HOUR + RETRY);
    h.checkMeta.mockResolvedValueOnce({ kind: "cooling-down", until: at(12, 1) + 5 * HOUR });
    await advance(RETRY);
    expect(h.mem.writes.at(-1)?.retryAt).toBe(at(12, 1) + 5 * HOUR + 2 * RETRY);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
    dc.stop();
  });
});

describe("a new UTC day while running (R9.3, criterion 16)", () => {
  it("lets the fic in flight finish, then discards the old list and starts a fresh check over everyone", async () => {
    const h = setup({
      fics: [fic(1), fic(2), fic(3)],
      time: { hour: 23, minute: 30 },
      initial: state({ lastCheckAt: at(23, 30, 9) }),
    });
    vi.setSystemTime(at(23, 30));
    let release: (m: MetaCheck) => void = () => undefined;
    h.checkMeta.mockImplementationOnce(
      () =>
        new Promise<MetaCheck>((resolve) => {
          release = resolve;
        }),
    );
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    vi.setSystemTime(at(23, 30, 11)); // a day passes while fic 1 is in flight
    release(metaOf(fic(1)));
    await advance(0);
    expect(h.calls()).toEqual(["1"]); // paused before the next
    await advance(PAUSE);
    expect(h.mem.writes.at(-1)).toMatchObject({ lastCheckAt: at(23, 30, 11) + PAUSE });
    // the old list [2, 3] was discarded: a fresh one over every followed fic began
    expect(
      h.mem.writes.some(
        (w) => w.lastCheckAt === at(23, 30, 11) + PAUSE && w.remaining.join() === "1,2,3",
      ),
    ).toBe(true);
    await advance(2 * PAUSE);
    expect(h.calls()).toEqual(["1", "1", "2", "3"]);
    dc.stop();
  });
});

describe("a fic unfollowed while waiting (R9.7, criterion 18)", () => {
  it("is skipped without a request and without a pause", async () => {
    const h = setup({
      fics: [fic(1), fic(3)],
      initial: state({ lastCheckAt: at(12) - DAY_MS, remaining: ["1", "2", "3"], retryAt: at(12, 1) }),
    });
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    await advance(PAUSE); // pause after 1, then 2 skipped with no pause, then 3
    expect(h.calls()).toEqual(["1", "3"]);
    dc.stop();
  });
});

describe("stop() (R3.5, design Shutdown)", () => {
  it("clears the wake-up timer", () => {
    const h = setup({});
    const dc = h.create();
    dc.start();
    expect(vi.getTimerCount()).toBe(1);
    dc.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(dc.nextWakeAt()).toBeUndefined();
  });

  it("clears the pause timer and ends the loop with no further call", async () => {
    const h = setup({ fics: [fic(1), fic(2)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(vi.getTimerCount()).toBe(1); // the pause
    dc.stop();
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR);
    expect(h.calls()).toEqual(["1"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a request in flight when stop() is called is not followed by another call or a timer", async () => {
    const h = setup({ fics: [fic(1), fic(2)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(12, 1));
    let release: (m: MetaCheck) => void = () => undefined;
    h.checkMeta.mockImplementationOnce(
      () =>
        new Promise<MetaCheck>((resolve) => {
          release = resolve;
        }),
    );
    const dc = h.create();
    dc.start();
    await advance(0);
    dc.stop();
    release(metaOf(fic(1)));
    await advance(HOUR);
    expect(h.calls()).toEqual(["1"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("state write failure", () => {
  it("is logged and the check goes on", async () => {
    const h = setup({ fics: [fic(1), fic(2)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    h.mem.fail(true);
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(PAUSE);
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.logger.error).toHaveBeenCalled();
    dc.stop();
  });
});

// ---------------------------------------------------------------------------------------------
// Per-fic decisions, give-up records and messages (T14)
// ---------------------------------------------------------------------------------------------

/** Starts a due check at 12:01 and lets it run to its end (or its stop). */
async function runCheck(h: Harness, initial?: DailyCheckState): Promise<DailyCheck> {
  vi.setSystemTime(at(12, 1));
  const dc = h.create(initial ?? h.opts.initial ?? state({ lastCheckAt: at(12) - DAY_MS }));
  dc.start();
  await advance(20 * PAUSE);
  return dc;
}

/** What `checkMeta` answers for each work id; anything else gets the stored values back unchanged. */
function answers(h: Harness, byId: Record<string, MetaCheck>): void {
  h.checkMeta.mockImplementation(async (ref) => {
    const given = byId[ref.workId];
    if (given) return given;
    const f = h.list.find((x) => x.workId === ref.workId);
    return f ? metaOf(f) : { kind: "unusable", reason: "not followed" };
  });
}

const grown = (f: FollowedFic, chapters: number, over: Partial<FicMeta> = {}): MetaCheck =>
  metaOf(f, { chapters, ...over });

describe("nothing to do (R5.6, R11.1, criterion 10)", () => {
  it("an unchanged count sends nothing and changes nothing", async () => {
    const h = setup({ fics: [fic(1, 5), fic(2, 8)] });
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.deliverUpdate).not.toHaveBeenCalled();
    expect(h.unfollow).not.toHaveBeenCalled();
    expect(h.discardQueued).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });
});

describe("new chapters, replacement, completed (R5.8, R6.1, R7, criteria 8, 11, 12, 22)", () => {
  it("grown: deliverUpdate({from: stored, to: n}) with no replaces; delivered adds no message from the check", async () => {
    const f = fic(1, 5, { remoteFile: "1-Fic.epub" });
    const h = setup({ fics: [f] });
    answers(h, { "1": grown(f, 7) });
    const dc = await runCheck(h);
    expect(h.deliverUpdate).toHaveBeenCalledTimes(1);
    expect(h.deliverUpdate.mock.calls[0]?.[0]).toEqual({
      workId: "1",
      url: f.url,
      fromChapters: 5,
      toChapters: 7,
    });
    expect(h.deliverUpdate.mock.calls[0]?.[1]).toBe(h.notify);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.unfollow).not.toHaveBeenCalled();
    dc.stop();
  });

  it("fewer chapters: a replacement carrying the follow's remoteFile; with none, replaces is absent", async () => {
    const a = fic(1, 12, { remoteFile: "1-Old.epub" });
    const b = fic(2, 12);
    const h = setup({ fics: [a, b] });
    answers(h, { "1": grown(a, 10), "2": grown(b, 10) });
    const dc = await runCheck(h);
    expect(h.deliverUpdate.mock.calls.map(([req]) => req)).toEqual([
      { workId: "1", url: a.url, fromChapters: 12, toChapters: 10, replaces: "1-Old.epub" },
      { workId: "2", url: b.url, fromChapters: 12, toChapters: 10 },
    ]);
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });

  it("Completed with n ≤ stored: unfollow, one completeUnfollowed message, no download, no second meta call", async () => {
    const same = fic(1, 5);
    const fewer = fic(2, 9);
    const h = setup({ fics: [same, fewer] });
    answers(h, {
      "1": grown(same, 5, { status: "completed" }),
      "2": grown(fewer, 8, { status: "completed" }),
    });
    const dc = await runCheck(h);
    expect(h.unfollow.mock.calls.map(([id]) => id)).toEqual(["1", "2"]);
    expect(h.notify.mock.calls).toEqual([
      [dailyCheckMessages.completeUnfollowed("Fic 1")],
      [dailyCheckMessages.completeUnfollowed("Fic 2")],
    ]);
    expect(h.deliverUpdate).not.toHaveBeenCalled();
    expect(h.checkMeta).toHaveBeenCalledTimes(2);
    dc.stop();
  });

  it("Completed with n > stored: delivered first; the check itself neither unfollows nor sends", async () => {
    const f = fic(1, 5);
    const h = setup({ fics: [f] });
    answers(h, { "1": grown(f, 7, { status: "completed" }) });
    const dc = await runCheck(h);
    expect(h.deliverUpdate).toHaveBeenCalledTimes(1);
    expect(h.unfollow).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.checkMeta).toHaveBeenCalledTimes(1);
    dc.stop();
  });
});

describe("deleted and unusable works (R5.5, R8, criteria 13, 24, 29)", () => {
  it("gone: unfollow, then discardQueued, state cleaned, then one noLongerOnAo3 message; no Kindle call exists", async () => {
    const f = fic(1, 5);
    const g = fic(2, 5);
    const h = setup({ fics: [f, g], initial: state({ lastCheckAt: at(12) - DAY_MS, gaveUp: { "1": 7, "2": 9 } }) });
    answers(h, { "1": { kind: "gone" } });
    let snapshot: DailyCheckState | undefined;
    h.notify.mockImplementation(async () => {
      snapshot = h.mem.writes.at(-1);
    });
    const dc = await runCheck(h);
    expect(h.unfollow).toHaveBeenCalledWith("1");
    expect(h.discardQueued).toHaveBeenCalledWith({ workId: "1", url: f.url });
    expect(h.unfollow.mock.invocationCallOrder[0]).toBeLessThan(h.discardQueued.mock.invocationCallOrder[0] ?? 0);
    expect(h.discardQueued.mock.invocationCallOrder[0]).toBeLessThan(h.notify.mock.invocationCallOrder[0] ?? 0);
    expect(snapshot?.remaining).not.toContain("1");
    expect(snapshot?.gaveUp).toEqual({ "2": 9 });
    expect(h.notify.mock.calls).toEqual([[dailyCheckMessages.noLongerOnAo3("Fic 1")]]);
    expect(h.calls()).toEqual(["1", "2"]);
    dc.stop();
  });

  it("gone: a failing discardQueued is logged and the rest still runs", async () => {
    const f = fic(1, 5);
    const h = setup({ fics: [f] });
    answers(h, { "1": { kind: "gone" } });
    h.discardQueued.mockRejectedValue(new Error("disk"));
    const dc = await runCheck(h);
    expect(h.logger.error).toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(dailyCheckMessages.noLongerOnAo3("Fic 1"));
    dc.stop();
  });

  it("unusable: only a warning, the follow stays, nothing is sent, on several days in a row", async () => {
    const f = fic(1, 5);
    const h = setup({ fics: [f] });
    answers(h, { "1": { kind: "unusable", reason: "Adult check required" } });
    const dc = await runCheck(h);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
    await advance(DAY_MS);
    expect(h.calls()).toEqual(["1", "1"]);
    expect(h.logger.warn).toHaveBeenCalledTimes(2);
    expect(h.unfollow).not.toHaveBeenCalled();
    expect(h.discardQueued).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });
});

describe("failures that skip the fic (R5.9, criterion 23)", () => {
  it.each(["http-error", "other"] as const)("%s on fic 2 of 5: warning with the work id, not kept, 3 to 5 still checked, asked again tomorrow", async (failure) => {
    const all = [fic(1), fic(2), fic(3), fic(4), fic(5)];
    const h = setup({ fics: all });
    answers(h, { "2": { kind: "failed", failure, detail: "HTTPErrorFFF (503)" } });
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1", "2", "3", "4", "5"]);
    expect(h.logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ workId: "2" }));
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [] });
    expect(h.notify).not.toHaveBeenCalled();
    await advance(DAY_MS);
    expect(h.calls().filter((id) => id === "2")).toHaveLength(2);
    dc.stop();
  });
});

describe("queue skip (R6.4, criteria 28, 30)", () => {
  it("in-queue from deliverUpdate is done: out of remaining, no retry, no pause", async () => {
    const f = fic(1, 5);
    const g = fic(2, 5);
    const h = setup({ fics: [f, g] });
    answers(h, { "1": grown(f, 7) });
    h.deliverUpdate.mockResolvedValue({ kind: "in-queue" });
    vi.setSystemTime(at(12, 1));
    const dc = h.create(state({ lastCheckAt: at(12) - DAY_MS }));
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1", "2"]); // no pause between them
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [] });
    await advance(RETRY * 2);
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });

  it("in-queue from checkMeta leaves remaining and is asked again by the next daily check", async () => {
    const h = setup({ fics: [fic(1)] });
    h.checkMeta.mockResolvedValueOnce({ kind: "in-queue" });
    const dc = await runCheck(h);
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [] });
    await advance(DAY_MS);
    expect(h.calls()).toEqual(["1", "1"]);
    dc.stop();
  });
});

describe("deliverUpdate results (R6.5, R6.9, R6.10, R10.1, criteria 9, 14, 26, 27)", () => {
  const all = [fic(1, 5), fic(2, 5), fic(3, 5)];
  const withGrowth = (h: Harness) => answers(h, { "1": grown(all[0] as FollowedFic, 7) });

  it("queued with ao3Unreachable stops the check, keeps the rest (not the fic) and retries in retryMs", async () => {
    const h = setup({ fics: all });
    withGrowth(h);
    h.deliverUpdate.mockResolvedValueOnce({ kind: "queued", ao3Unreachable: true });
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1"]);
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: ["2", "3"], retryAt: at(12, 1) + RETRY });
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
    expect(h.notify).not.toHaveBeenCalled();
    await advance(RETRY + 2 * PAUSE);
    expect(h.calls()).toEqual(["1", "2", "3"]);
    dc.stop();
  });

  it.each([
    ["queued, Kindle or 403/5xx", { kind: "queued", ao3Unreachable: false }],
    ["failed (permanent, first attempt)", { kind: "failed", detail: "cannot launch" }],
    ["delivered", { kind: "delivered" }],
  ] as const)("%s goes on with the next fic", async (_label, result) => {
    const h = setup({ fics: all });
    withGrowth(h);
    h.deliverUpdate.mockResolvedValueOnce(result);
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1", "2", "3"]);
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [] });
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });

  it("cooling-down stops with the fic kept first", async () => {
    const h = setup({ fics: all });
    withGrowth(h);
    h.deliverUpdate.mockResolvedValueOnce({ kind: "cooling-down", until: at(12, 1) + 6 * HOUR });
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1"]);
    expect(h.mem.writes.at(-1)).toMatchObject({
      remaining: ["1", "2", "3"],
      retryAt: at(12, 1) + 6 * HOUR,
    });
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });
});

describe("give-up records (R6.8, criteria 25, 27, 31)", () => {
  it("onUpdateGaveUp persists the count", async () => {
    const h = setup({ fics: [fic(1)] });
    const dc = h.create();
    dc.onUpdateGaveUp({ workId: "1", chapters: 7 });
    await advance(0);
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({ "1": 7 });
  });

  it("onManualDelivery deletes the record and persists", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ gaveUp: { "1": 7, "2": 3 } }) });
    const dc = h.create();
    dc.onManualDelivery("1");
    await advance(0);
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({ "2": 3 });
  });

  it("growth: a count ≤ the record downloads nothing, sends nothing and leaves remaining; a higher one deletes the record and delivers", async () => {
    const f = fic(1, 5);
    const h = setup({ fics: [f], initial: state({ lastCheckAt: at(12) - DAY_MS, gaveUp: { "1": 7 } }) });
    answers(h, { "1": grown(f, 7) });
    const dc = await runCheck(h);
    expect(h.deliverUpdate).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [], gaveUp: { "1": 7 } });
    answers(h, { "1": grown(f, 6) });
    await advance(DAY_MS);
    expect(h.deliverUpdate).not.toHaveBeenCalled();
    answers(h, { "1": grown(f, 8) });
    await advance(DAY_MS);
    expect(h.deliverUpdate).toHaveBeenCalledTimes(1);
    expect(h.deliverUpdate.mock.calls[0]?.[0]).toMatchObject({ fromChapters: 5, toChapters: 8 });
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({});
    dc.stop();
  });

  it("replacement: the record blocks only the same count", async () => {
    const f = fic(1, 12);
    const h = setup({ fics: [f], initial: state({ lastCheckAt: at(12) - DAY_MS, gaveUp: { "1": 10 } }) });
    answers(h, { "1": grown(f, 10) });
    const dc = await runCheck(h);
    expect(h.deliverUpdate).not.toHaveBeenCalled();
    answers(h, { "1": grown(f, 9) });
    await advance(DAY_MS);
    expect(h.deliverUpdate).toHaveBeenCalledTimes(1);
    expect(h.deliverUpdate.mock.calls[0]?.[0]).toMatchObject({ fromChapters: 12, toChapters: 9 });
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({});
    dc.stop();
  });

  it("a fic whose manual link was given up has no record: the next check reads it normally and delivers an update", async () => {
    const f = fic(1, 5);
    const h = setup({ fics: [f] });
    answers(h, { "1": grown(f, 6) });
    const dc = await runCheck(h);
    expect(h.deliverUpdate).toHaveBeenCalledTimes(1);
    dc.stop();
  });

  it("records of fics no longer followed are dropped when a fresh check begins", async () => {
    const h = setup({
      fics: [fic(1)],
      initial: state({ lastCheckAt: at(12) - DAY_MS, gaveUp: { "1": 7, "99": 4 } }),
    });
    const dc = await runCheck(h);
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({ "1": 7 });
    dc.stop();
  });

  it("the record never blocks a Completed unfollow or a deleted work, and both drop it", async () => {
    const done = fic(1, 5);
    const lost = fic(2, 5);
    const h = setup({
      fics: [done, lost],
      initial: state({ lastCheckAt: at(12) - DAY_MS, gaveUp: { "1": 5, "2": 5 } }),
    });
    answers(h, { "1": grown(done, 5, { status: "completed" }), "2": { kind: "gone" } });
    const dc = await runCheck(h);
    expect(h.unfollow.mock.calls.map(([id]) => id)).toEqual(["1", "2"]);
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({});
    dc.stop();
  });

  it("a hook firing during a run loses neither write", async () => {
    const h = setup({
      fics: [fic(1), fic(2)],
      initial: state({ lastCheckAt: at(12) - DAY_MS, gaveUp: { "8": 3 } }),
    });
    vi.setSystemTime(at(12, 1));
    let release: (m: MetaCheck) => void = () => undefined;
    h.checkMeta.mockImplementationOnce(
      () =>
        new Promise<MetaCheck>((resolve) => {
          release = resolve;
        }),
    );
    const dc = h.create();
    // the record for "8" (not followed) would be dropped by a fresh check, so keep it followed
    h.list.push(fic(8));
    dc.start();
    await advance(0);
    dc.onUpdateGaveUp({ workId: "9", chapters: 4 });
    dc.onManualDelivery("8");
    release(metaOf(fic(1)));
    await advance(10 * PAUSE);
    expect(h.calls()).toEqual(["1", "2", "8"]);
    expect(h.mem.writes.at(-1)?.gaveUp).toEqual({ "9": 4 });
    expect(h.mem.writes.at(-1)?.remaining).toEqual([]);
    dc.stop();
  });
});

describe("failures around messages (R11.1)", () => {
  it("a notify failure is logged and ignored", async () => {
    const f = fic(1, 5);
    const g = fic(2, 5);
    const h = setup({ fics: [f, g] });
    answers(h, { "1": grown(f, 5, { status: "completed" }) });
    h.notify.mockRejectedValue(new Error("telegram down"));
    const dc = await runCheck(h);
    expect(h.logger.warn).toHaveBeenCalled();
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.unfollow).toHaveBeenCalledWith("1");
    dc.stop();
  });

  it("an unfollow write failure is logged, nothing is sent and the fic is skipped", async () => {
    const f = fic(1, 5);
    const g = fic(2, 5);
    const h = setup({ fics: [f, g] });
    answers(h, { "1": grown(f, 5, { status: "completed" }) });
    h.unfollow.mockRejectedValueOnce(new Error("disk full"));
    const dc = await runCheck(h);
    expect(h.logger.error).toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.mem.writes.at(-1)?.remaining).toEqual([]);
    dc.stop();
  });

  it("not-followed on unfollow (a tap raced the check) sends nothing", async () => {
    const f = fic(1, 5);
    const h = setup({ fics: [f] });
    answers(h, { "1": grown(f, 5, { status: "completed" }) });
    h.unfollow.mockResolvedValueOnce({ kind: "not-followed" });
    const dc = await runCheck(h);
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });

  it("no message for an equal, unusable, skipped, interrupted or postponed fic", async () => {
    const all = [fic(1), fic(2), fic(3), fic(4), fic(5)];
    const h = setup({ fics: all });
    answers(h, {
      "2": { kind: "unusable", reason: "login" },
      "3": { kind: "failed", failure: "http-error", detail: "(503)" },
      "4": { kind: "in-queue" },
      "5": { kind: "failed", failure: "network", detail: "down" },
    });
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1", "2", "3", "4", "5"]);
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });
});

describe("thrown errors", () => {
  it("a DownloadLaunchError from checkMeta is logged at error level and the fic skipped", async () => {
    const h = setup({ fics: [fic(1), fic(2)] });
    h.checkMeta.mockRejectedValueOnce(new DownloadLaunchError("fanficfare", new Error("ENOENT")));
    const dc = await runCheck(h);
    expect(h.logger.error).toHaveBeenCalled();
    expect(h.calls()).toEqual(["1", "2"]);
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: [] });
    expect(h.notify).not.toHaveBeenCalled();
    dc.stop();
  });

  it("any other throw is an interruption: the fic and the rest are kept, retry in retryMs", async () => {
    const h = setup({ fics: [fic(1), fic(2)] });
    h.checkMeta.mockRejectedValueOnce(new Error("boom"));
    const dc = await runCheck(h);
    expect(h.calls()).toEqual(["1"]);
    expect(h.mem.writes.at(-1)).toMatchObject({ remaining: ["1", "2"], retryAt: at(12, 1) + RETRY });
    expect(h.notify).not.toHaveBeenCalled();
    await advance(RETRY);
    expect(h.calls()).toEqual(["1", "1", "2"]);
    dc.stop();
  });
});

describe("snapshot() (feature 7, R5.1, criterion 10)", () => {
  it("before any check: no lastCheckAt, not running, nothing left, next = the next scheduled time", () => {
    const h = setup({ fics: [fic(1)] });
    vi.setSystemTime(at(11, 0));
    const dc = h.create();
    expect(dc.snapshot()).toEqual({ running: false, remaining: 0, nextAt: at(12) });
  });

  it("during a run: running, with the fics left", async () => {
    const h = setup({ fics: [fic(1), fic(2), fic(3)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    h.checkMeta.mockImplementation(() => new Promise<MetaCheck>(() => undefined));
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    const snap = dc.snapshot();
    expect(snap.running).toBe(true);
    expect(snap.remaining).toBe(3);
    expect(snap.lastCheckAt).toBe(at(12, 1));
    dc.stop();
  });

  it("paused waiting to retry: not running, retryAt and the fics left", () => {
    const h = setup({
      fics: [fic(1), fic(2)],
      initial: state({ lastCheckAt: at(12), remaining: ["1", "2"], retryAt: at(14) }),
    });
    vi.setSystemTime(at(13));
    const dc = h.create();
    expect(dc.snapshot()).toEqual({
      lastCheckAt: at(12),
      running: false,
      remaining: 2,
      retryAt: at(14),
      nextAt: at(12, 0, 11),
    });
  });

  it("after a finished run: lastCheckAt is its start, nothing left, next is tomorrow", async () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(12, 1));
    const dc = h.create();
    dc.start();
    await advance(0);
    await advance(0);
    expect(h.calls()).toEqual(["1"]);
    expect(dc.snapshot()).toEqual({ lastCheckAt: at(12, 1), running: false, remaining: 0, nextAt: at(12, 0, 11) });
    dc.stop();
  });

  it("a due check that has not started yet reports today's scheduled time as next", () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(13));
    const dc = h.create();
    expect(dc.snapshot().nextAt).toBe(at(12));
  });

  it("writes nothing and arms no timer", () => {
    const h = setup({ fics: [fic(1)], initial: state({ lastCheckAt: at(12) - DAY_MS }) });
    vi.setSystemTime(at(13));
    const dc = h.create();
    dc.snapshot();
    expect(h.mem.writes).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
