import { describe, expect, it, vi } from "vitest";
import {
  backoffFor,
  createQueue,
  DEFAULT_BACKOFF_MS,
  DEFAULT_GIVE_UP_AFTER_MS,
  shouldGiveUp,
} from "./queue.js";
import type { FicMeta } from "../fanfic/index.js";
import type { QueueItem, QueueState, StateStore } from "./state.js";

const MIN = 60_000;

function memoryStore(initial: QueueItem[] = []) {
  const writes: QueueState[] = [];
  const store: StateStore = {
    read: async () => ({ state: { version: 1, items: initial } }),
    write: vi.fn(async (state: QueueState) => {
      writes.push(structuredClone(state));
    }),
  };
  return { store, writes };
}

function setup(opts: { now?: number; initial?: QueueItem[] } = {}) {
  let now = opts.now ?? 1_000_000;
  const { store, writes } = memoryStore();
  const onChange = vi.fn();
  const queue = createQueue({
    store,
    initial: opts.initial ?? [],
    now: () => now,
    onChange,
    newId: () => "id-1",
  });
  return { queue, writes, onChange, setNow: (n: number) => (now = n), store };
}

describe("backoffFor (R3.3)", () => {
  it("returns 1, 2, 4, 8, 15 minutes for attempts 0..4", () => {
    expect([0, 1, 2, 3, 4].map((a) => backoffFor(a))).toEqual([1, 2, 4, 8, 15].map((m) => m * MIN));
  });

  it("returns undefined past the last step: there is no ceiling to repeat", () => {
    expect(backoffFor(5)).toBeUndefined();
  });

  it("the default ladder adds up exactly to the default 30-minute window", () => {
    expect(DEFAULT_BACKOFF_MS.reduce((a, b) => a + b, 0)).toBe(DEFAULT_GIVE_UP_AFTER_MS);
  });

  it("uses a configured ladder", () => {
    expect(backoffFor(1, [10, 20])).toBe(20);
    expect(backoffFor(2, [10, 20])).toBeUndefined();
  });
});

describe("shouldGiveUp (R4.1)", () => {
  const item = { firstQueuedAt: 0 } as QueueItem;
  it("false at 29 min, true at 31 min", () => {
    expect(shouldGiveUp(item, 29 * MIN)).toBe(false);
    expect(shouldGiveUp(item, 31 * MIN)).toBe(true);
  });
  it("uses a configured window", () => {
    expect(shouldGiveUp(item, 11, 10)).toBe(true);
    expect(shouldGiveUp(item, 10, 10)).toBe(false);
  });
});

describe("enqueue", () => {
  it("persists the item with consistent firstQueuedAt and nextAttemptAt (R2.1)", async () => {
    const { queue, writes, onChange } = setup({ now: 5_000 });
    const item = await queue.enqueue({
      url: "https://archiveofourown.org/works/1",
      stage: "download",
      error: "HTTP Error 429",
    });
    expect(item).toEqual({
      id: "id-1",
      url: "https://archiveofourown.org/works/1",
      stage: "download",
      attempts: 0,
      firstQueuedAt: 5_000,
      nextAttemptAt: 5_000 + 1 * MIN,
      lastError: "HTTP Error 429",
    });
    expect(writes).toEqual([{ version: 1, items: [item] }]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit id, the EPUB and the title for an upload-stage item (R1.3)", async () => {
    const { queue } = setup();
    const item = await queue.enqueue({
      id: "abc",
      url: "u",
      stage: "upload",
      epubPath: "/spool/abc/x.epub",
      title: "T",
      error: "Host is down",
    });
    expect(item).toMatchObject({ id: "abc", stage: "upload", epubPath: "/spool/abc/x.epub", title: "T" });
    expect(queue.items()).toEqual([item]);
  });

  it("onChange runs only AFTER the state was persisted (R2.1)", async () => {
    const { queue, store, onChange } = setup();
    vi.mocked(store.write).mockImplementationOnce(async () => {
      expect(onChange).not.toHaveBeenCalled();
    });
    await queue.enqueue({ url: "u", stage: "download", error: "e" });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("promoteToUpload (R3.2)", () => {
  it("moves to stage upload with the EPUB and title, keeping firstQueuedAt (the window does not reset)", async () => {
    const { queue, setNow, writes } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    setNow(3 * MIN);
    const promoted = await queue.promoteToUpload("id-1", "/spool/id-1/x.epub", "Title");
    expect(promoted).toMatchObject({
      stage: "upload",
      epubPath: "/spool/id-1/x.epub",
      title: "Title",
      firstQueuedAt: 0,
    });
    expect(writes.at(-1)?.items).toEqual([promoted]);
  });
});

describe("meta (feature 5, R2.5)", () => {
  const meta: FicMeta = {
    workId: "1",
    url: "https://archiveofourown.org/works/1",
    title: "Title",
    author: "A",
    chapters: 3,
    status: "in-progress",
  };

  it("promoteToUpload stores the download's meta and persists it", async () => {
    const { queue, writes } = setup();
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    const promoted = await queue.promoteToUpload("id-1", "/spool/id-1/x.epub", "Title", meta);
    expect(promoted.meta).toEqual(meta);
    expect(writes.at(-1)?.items[0]?.meta).toEqual(meta);
  });

  it("promoteToUpload without meta leaves the item without it", async () => {
    const { queue } = setup();
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    expect((await queue.promoteToUpload("id-1", "/p", "T")).meta).toBeUndefined();
  });

  it("promoteToUpload on a deferred item sets meta and drops deferred (#7, kindle-wait-queue T4)", async () => {
    const { queue } = setup();
    await queue.enqueue({ url: "u", stage: "download", error: "429", deferredUntil: 7 * HOUR });
    const promoted = await queue.promoteToUpload("id-1", "/p", "T", meta);
    expect(promoted).toMatchObject({ stage: "upload", meta });
    expect(promoted.deferred).toBeUndefined();
  });

  it("a deferred item enqueued straight away (cooldown) has no meta (#7)", async () => {
    const { queue } = setup();
    const item = await queue.enqueue({ url: "u", stage: "download", error: "429", deferredUntil: 7 * HOUR });
    expect(item.deferred).toBe(true);
    expect(item.meta).toBeUndefined();
  });

  it("enqueue keeps the meta of an upload-stage item", async () => {
    const { queue } = setup();
    const item = await queue.enqueue({ url: "u", stage: "upload", epubPath: "/p", title: "T", meta, error: "e" });
    expect(item.meta).toEqual(meta);
  });
});

describe("recordFailure (R3.3, R4.1)", () => {
  it("increments attempts, stores the error and schedules the next step of the ladder", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "upload", error: "first" });
    setNow(1 * MIN);
    const outcome = await queue.recordFailure("id-1", "second");
    expect(outcome).toEqual({
      giveUp: false,
      deferred: false,
      waitingForKindle: false,
      item: expect.objectContaining({ attempts: 1, lastError: "second", nextAttemptAt: 3 * MIN }),
    });
  });

  it("walks the full ladder: retries at 1, 3, 7, 15, 30 min, then gives up a download", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "e" });
    const times: number[] = [queue.items()[0]!.nextAttemptAt];
    for (;;) {
      setNow(times.at(-1)!);
      const outcome = await queue.recordFailure("id-1", "e");
      if (outcome.giveUp) break;
      times.push(outcome.item.nextAttemptAt);
    }
    expect(times).toEqual([1, 3, 7, 15, 30].map((m) => m * MIN));
    expect(queue.items()).toEqual([]);
  });

  it("gives up a download when the window passed (e.g. the daemon was down), removing and persisting", async () => {
    const { queue, setNow, writes } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "e" });
    setNow(31 * MIN);
    const outcome = await queue.recordFailure("id-1", "last error");
    expect(outcome).toEqual({
      giveUp: true,
      deferred: false,
      waitingForKindle: false,
      item: expect.objectContaining({ lastError: "last error" }),
    });
    expect(queue.items()).toEqual([]);
    expect(writes.at(-1)).toEqual({ version: 1, items: [] });
  });
});

describe("waiting for the Kindle (kindle-wait-queue S1–S3)", () => {
  it("an upload walks the ladder, then waits for the Kindle every 30 min instead of giving up (S1, S2)", async () => {
    const { queue, setNow, writes } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "upload", epubPath: "/p", title: "T", error: "e" });
    const times: number[] = [queue.items()[0]!.nextAttemptAt];
    for (const _ of [1, 2, 3, 4]) {
      setNow(times.at(-1)!);
      const outcome = await queue.recordFailure("id-1", "e");
      expect(outcome).toMatchObject({ giveUp: false, waitingForKindle: false });
      times.push(outcome.item.nextAttemptAt);
    }
    setNow(times.at(-1)!);
    const entered = await queue.recordFailure("id-1", "Host is down");
    expect(times).toEqual([1, 3, 7, 15, 30].map((m) => m * MIN));
    expect(entered).toEqual({
      giveUp: false,
      deferred: false,
      waitingForKindle: true,
      item: expect.objectContaining({
        waitingForKindle: true,
        lastError: "Host is down",
        nextAttemptAt: 60 * MIN,
        epubPath: "/p",
      }),
    });
    expect(queue.items()).toEqual([entered.item]);
    expect(writes.at(-1)?.items).toEqual([entered.item]);
  });

  it("once waiting, every failure is silent and 30 min apart, with no limit (S2, S3)", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "upload", epubPath: "/p", error: "e" });
    setNow(31 * MIN);
    expect(await queue.recordFailure("id-1", "e")).toMatchObject({ waitingForKindle: true });
    for (let at = 61 * MIN; at < 7 * 24 * HOUR; at += 30 * MIN) {
      setNow(at);
      const outcome = await queue.recordFailure("id-1", "e");
      expect(outcome).toMatchObject({
        giveUp: false,
        deferred: false,
        waitingForKindle: false,
        item: { waitingForKindle: true, nextAttemptAt: at + 30 * MIN },
      });
    }
    expect(queue.items()).toHaveLength(1);
  });

  it("an upload enqueued long ago (daemon down) enters the wait instead of giving up (S1)", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "upload", epubPath: "/p", error: "e" });
    setNow(3 * 24 * HOUR);
    expect(await queue.recordFailure("id-1", "e")).toMatchObject({
      giveUp: false,
      waitingForKindle: true,
      item: { nextAttemptAt: 3 * 24 * HOUR + 30 * MIN },
    });
  });

  it("a download promoted to upload in the same retry waits for the Kindle when the copy fails (S1)", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "e" });
    setNow(31 * MIN);
    await queue.promoteToUpload("id-1", "/s/x.epub", "T");
    expect(await queue.recordFailure("id-1", "e")).toMatchObject({ giveUp: false, waitingForKindle: true });
  });

  it("a deferred (429) item that reached stage upload waits for the Kindle every 30 min and ends the AO3 cooldown (S1–S3, T4)", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await exhaustLadder(queue, setNow);
    await queue.recordFailure("id-1", "429", { rateLimited: true });
    await queue.promoteToUpload("id-1", "/s/x.epub", "T");
    expect(queue.cooldownUntil()).toBeUndefined();
    setNow(30 * HOUR);
    const entered = await queue.recordFailure("id-1", "Host is down");
    expect(entered).toMatchObject({ giveUp: false, deferred: false, waitingForKindle: true, item: { nextAttemptAt: 30 * HOUR + 30 * MIN } });
    expect(entered.item.deferred).toBeUndefined();
    setNow(30 * HOUR + 30 * MIN);
    expect(await queue.recordFailure("id-1", "Host is down")).toMatchObject({ waitingForKindle: false, item: { nextAttemptAt: 31 * HOUR } });
    expect(queue.cooldownUntil()).toBeUndefined();
  });

  it("uses the configured kindleRetryMs (S2)", async () => {
    let now = 0;
    const { store } = memoryStore();
    const queue = createQueue({
      store,
      initial: [],
      now: () => now,
      newId: () => "id-1",
      backoffMs: [MIN],
      giveUpAfterMs: MIN,
      kindleRetryMs: 10 * MIN,
    });
    await queue.enqueue({ url: "u", stage: "upload", epubPath: "/p", error: "e" });
    now = MIN;
    expect(await queue.recordFailure("id-1", "e")).toMatchObject({
      waitingForKindle: true,
      item: { nextAttemptAt: 11 * MIN },
    });
  });
});

const HOUR = 60 * MIN;

/** Enqueues a download at t=0 and walks the 30-minute ladder with ordinary failures up to its last step. */
async function exhaustLadder(queue: ReturnType<typeof setup>["queue"], setNow: (n: number) => void) {
  await queue.enqueue({ url: "u", stage: "download", error: "429" });
  for (const m of [1, 3, 7, 15]) {
    setNow(m * MIN);
    await queue.recordFailure("id-1", "429", { rateLimited: true });
  }
  setNow(30 * MIN);
}

describe("rate-limit deferral (S1–S4)", () => {
  it("a rate-limited failure at the end of the ladder defers the item 2 h later instead of giving up (S1, S3)", async () => {
    const { queue, setNow, writes } = setup({ now: 0 });
    await exhaustLadder(queue, setNow);
    const outcome = await queue.recordFailure("id-1", "HTTP Error 429", { rateLimited: true });
    expect(outcome).toEqual({
      giveUp: false,
      deferred: true,
      waitingForKindle: false,
      item: expect.objectContaining({
        deferred: true,
        lastError: "HTTP Error 429",
        nextAttemptAt: 30 * MIN + 2 * HOUR,
        firstQueuedAt: 0,
      }),
    });
    expect(queue.items()).toEqual([outcome.item]);
    expect(writes.at(-1)?.items).toEqual([outcome.item]);
  });

  it("a non-rate-limited failure at the end of the ladder still gives up (S2)", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await exhaustLadder(queue, setNow);
    const outcome = await queue.recordFailure("id-1", "timed out");
    expect(outcome).toMatchObject({ giveUp: true, deferred: false });
    expect(queue.items()).toEqual([]);
  });

  it("a rate-limited failure before the ladder ends keeps the normal backoff", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    setNow(1 * MIN);
    const outcome = await queue.recordFailure("id-1", "429", { rateLimited: true });
    expect(outcome).toMatchObject({ giveUp: false, deferred: false, item: { nextAttemptAt: 3 * MIN } });
    expect(outcome.item.deferred).toBeUndefined();
  });

  it("a deferred item retries every 2 h, silently, and never gives up (S4)", async () => {
    const { queue, setNow, writes } = setup({ now: 0 });
    await exhaustLadder(queue, setNow);
    await queue.recordFailure("id-1", "429", { rateLimited: true });
    const times: number[] = [queue.items()[0]!.nextAttemptAt];
    // Well past the old 24 h limit: three days of 2-hourly failures.
    for (let i = 0; i < 36; i++) {
      setNow(times.at(-1)!);
      const outcome = await queue.recordFailure("id-1", "429", { rateLimited: true });
      expect(outcome).toMatchObject({ giveUp: false, deferred: false, waitingForKindle: false });
      times.push(outcome.item.nextAttemptAt);
    }
    expect(times).toEqual(Array.from({ length: 37 }, (_, i) => 30 * MIN + (2 * i + 2) * HOUR));
    expect(queue.items()).toEqual([expect.objectContaining({ id: "id-1", deferred: true, attempts: 41 })]);
    expect(writes.at(-1)?.items).toEqual(queue.items());
  });

  it("a deferred item that fails for another transient reason keeps the deferred cadence", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await exhaustLadder(queue, setNow);
    await queue.recordFailure("id-1", "429", { rateLimited: true });
    setNow(30 * MIN + 2 * HOUR);
    const outcome = await queue.recordFailure("id-1", "Host is down");
    expect(outcome).toMatchObject({
      giveUp: false,
      deferred: false,
      item: { deferred: true, nextAttemptAt: 30 * MIN + 4 * HOUR },
    });
  });

  it("uses the configured deferral delay", async () => {
    let now = 0;
    const { store } = memoryStore();
    const queue = createQueue({
      store,
      initial: [],
      now: () => now,
      newId: () => "id-1",
      backoffMs: [MIN],
      giveUpAfterMs: MIN,
      deferredRetryMs: HOUR,
    });
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    now = MIN;
    expect(await queue.recordFailure("id-1", "429", { rateLimited: true })).toMatchObject({
      deferred: true,
      item: { nextAttemptAt: MIN + HOUR },
    });
    now = MIN + HOUR;
    expect(await queue.recordFailure("id-1", "429")).toMatchObject({
      giveUp: false,
      item: { nextAttemptAt: MIN + 2 * HOUR },
    });
    now = MIN + 30 * HOUR;
    expect(await queue.recordFailure("id-1", "429")).toMatchObject({
      giveUp: false,
      item: { nextAttemptAt: MIN + 31 * HOUR },
    });
  });

  it("a rate-limited ladder end long after the first enqueue is still deferred, not given up", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    setNow(23 * HOUR); // e.g. the daemon was down for most of a day
    expect(await queue.recordFailure("id-1", "429", { rateLimited: true })).toMatchObject({
      giveUp: false,
      deferred: true,
      item: { deferred: true, nextAttemptAt: 25 * HOUR },
    });
    expect(queue.items()).toHaveLength(1);
  });

  it("an upload persisted with deferred: true (older file) ignores the cooldown and loses the flag on its next failure (T5a)", async () => {
    const upload: QueueItem = { id: "up", url: "u1", stage: "upload", epubPath: "/p", attempts: 9, firstQueuedAt: 0, nextAttemptAt: 10 * HOUR, lastError: "e", deferred: true };
    const download: QueueItem = { id: "dl", url: "u2", stage: "download", attempts: 6, firstQueuedAt: 0, nextAttemptAt: 9 * HOUR, lastError: "429", deferred: true };
    const { queue, setNow } = setup({ now: 10 * HOUR, initial: [upload, download] });
    expect(queue.cooldownUntil()).toBe(9 * HOUR);
    const first = await queue.recordFailure("up", "Host is down");
    expect(first).toMatchObject({ giveUp: false, waitingForKindle: true, item: { nextAttemptAt: 10 * HOUR + 30 * MIN } });
    expect(first.item.deferred).toBeUndefined();
    setNow(10 * HOUR + 30 * MIN);
    expect(await queue.recordFailure("up", "Host is down")).toMatchObject({ waitingForKindle: false });
  });

  it("promoteToUpload clears the deferred flag: the book is in hand, AO3 is no longer involved (kindle-wait-queue T4, supersedes L3)", async () => {
    const { queue, setNow } = setup({ now: 0 });
    await exhaustLadder(queue, setNow);
    await queue.recordFailure("id-1", "429", { rateLimited: true });
    const promoted = await queue.promoteToUpload("id-1", "/s/x.epub", "T");
    expect(promoted).toMatchObject({ stage: "upload" });
    expect(promoted.deferred).toBeUndefined();
    expect(queue.items()[0]?.deferred).toBeUndefined();
  });
});

describe("cooldown (S6)", () => {
  it("cooldownUntil is undefined while no item is deferred", async () => {
    const { queue } = setup({ now: 0 });
    await queue.enqueue({ url: "u", stage: "download", error: "429" });
    expect(queue.cooldownUntil()).toBeUndefined();
  });

  it("cooldownUntil is the earliest next attempt among deferred items", async () => {
    const deferredAt = (id: string, nextAttemptAt: number): QueueItem => ({
      id,
      url: "u",
      stage: "download",
      attempts: 5,
      firstQueuedAt: 0,
      nextAttemptAt,
      lastError: "429",
      deferred: true,
    });
    const { deferred: _d, ...plain } = deferredAt("p", 1);
    const { queue } = setup({ initial: [deferredAt("a", 9 * HOUR), deferredAt("b", 5 * HOUR), plain] });
    expect(queue.cooldownUntil()).toBe(5 * HOUR);
  });

  it("enqueue with deferredUntil stores a deferred item scheduled at that time", async () => {
    const { queue, writes } = setup({ now: 100 });
    const item = await queue.enqueue({ url: "u", stage: "download", error: "AO3 rate limit", deferredUntil: 7 * HOUR });
    expect(item).toEqual({
      id: "id-1",
      url: "u",
      stage: "download",
      attempts: 0,
      firstQueuedAt: 100,
      nextAttemptAt: 7 * HOUR,
      lastError: "AO3 rate limit",
      deferred: true,
    });
    expect(writes.at(-1)?.items).toEqual([item]);
  });
});

describe("remove and lookups", () => {
  it("remove deletes the item and persists; an unknown id is a no-op", async () => {
    const { queue, writes } = setup();
    await queue.enqueue({ url: "u", stage: "download", error: "e" });
    await queue.remove("nope");
    expect(queue.items()).toHaveLength(1);
    await queue.remove("id-1");
    expect(queue.items()).toEqual([]);
    expect(writes.at(-1)).toEqual({ version: 1, items: [] });
  });

  it("starts from the restored items (R2.3)", () => {
    const restored: QueueItem = {
      id: "r",
      url: "u",
      stage: "download",
      attempts: 2,
      firstQueuedAt: 0,
      nextAttemptAt: 5,
      lastError: "e",
    };
    const { queue } = setup({ initial: [restored] });
    expect(queue.items()).toEqual([restored]);
  });

  it("operations on an unknown id throw", async () => {
    const { queue } = setup();
    await expect(queue.promoteToUpload("x", "p", "t")).rejects.toThrow(/unknown queue item/);
    await expect(queue.recordFailure("x", "e")).rejects.toThrow(/unknown queue item/);
  });
});

describe("update fields (feature 6, R6.7, R6.8, R5.8)", () => {
  const update = { updateFrom: 12, updateTo: 14, replaces: "1-Title.epub" };
  const meta: FicMeta = {
    workId: "1",
    url: "https://archiveofourown.org/works/1",
    title: "Title",
    author: "A",
    chapters: 14,
    status: "in-progress",
    remoteFile: "1-Title.epub",
  };

  it("enqueue copies updateFrom, updateTo and replaces and persists them", async () => {
    const { queue, writes } = setup();
    const item = await queue.enqueue({ url: "u", stage: "upload", epubPath: "/p", title: "T", meta, error: "e", ...update });
    expect(item).toMatchObject(update);
    expect(item.meta).toEqual(meta);
    expect(writes.at(-1)?.items[0]).toMatchObject(update);
  });

  it("an enqueue without them leaves the fields absent", async () => {
    const { queue, writes } = setup();
    const item = await queue.enqueue({ url: "u", stage: "download", error: "e" });
    for (const key of ["updateFrom", "updateTo", "replaces"]) {
      expect(item).not.toHaveProperty(key);
      expect(writes.at(-1)?.items[0]).not.toHaveProperty(key);
    }
  });

  it("promoteToUpload keeps them", async () => {
    const { queue, writes } = setup();
    await queue.enqueue({ url: "u", stage: "download", error: "429", ...update });
    const promoted = await queue.promoteToUpload("id-1", "/p", "T", meta);
    expect(promoted).toMatchObject({ stage: "upload", ...update, meta });
    expect(writes.at(-1)?.items[0]).toMatchObject(update);
  });

  it("recordFailure keeps them; they coexist with deferred", async () => {
    const { queue } = setup();
    await queue.enqueue({ url: "u", stage: "download", error: "429", deferredUntil: 7 * HOUR, ...update });
    const out = await queue.recordFailure("id-1", "again");
    expect(out.item).toMatchObject({ deferred: true, ...update });
    expect(queue.items()[0]).toMatchObject({ deferred: true, ...update });
  });
});

describe("queued documents (kindle-wait-queue S4, S6)", () => {
  it("enqueue stores the document fields on an upload-stage item", async () => {
    const { queue, writes } = setup();
    const item = await queue.enqueue({
      url: "document:Libro.pdf",
      stage: "upload",
      epubPath: "/spool/id-1/Libro.pdf",
      title: "Libro.pdf",
      kind: "document",
      remoteFolder: "/mnt/us/documents/pdfs/",
      fileName: "Libro.pdf",
      error: "Host is down",
    });
    expect(item).toMatchObject({ kind: "document", remoteFolder: "/mnt/us/documents/pdfs/", fileName: "Libro.pdf" });
    expect(writes.at(-1)?.items[0]).toMatchObject({ kind: "document", fileName: "Libro.pdf" });
  });

  it("a fic item carries no document fields", async () => {
    const { queue } = setup();
    const item = await queue.enqueue({ url: "u", stage: "download", error: "x" });
    expect(item).not.toHaveProperty("kind");
    expect(item).not.toHaveProperty("remoteFolder");
    expect(item).not.toHaveProperty("fileName");
  });
});

describe("awaiting an answer and an approved overwrite (kindle-wait-queue S5, S4)", () => {
  const docInput = {
    url: "document:Libro.pdf",
    stage: "upload" as const,
    epubPath: "/spool/id-1/Libro.pdf",
    title: "Libro.pdf",
    kind: "document" as const,
    remoteFolder: "/mnt/us/documents/pdfs/",
    fileName: "Libro.pdf",
    error: "Host is down",
  };

  it("enqueue stores an approved overwrite", async () => {
    const { queue, writes } = setup();
    const item = await queue.enqueue({ ...docInput, overwrite: true });
    expect(item.overwrite).toBe(true);
    expect(writes.at(-1)?.items[0]).toMatchObject({ overwrite: true });
  });

  it("markAwaitingDecision persists the flag, notifies and keeps everything else", async () => {
    const { queue, writes, onChange } = setup();
    const before = await queue.enqueue(docInput);
    onChange.mockClear();
    await queue.markAwaitingDecision("id-1");
    expect(queue.items()).toEqual([{ ...before, awaitingDecision: true }]);
    expect(writes.at(-1)?.items).toEqual([{ ...before, awaitingDecision: true }]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("approveOverwrite sets overwrite and clears awaitingDecision", async () => {
    const { queue, writes } = setup();
    await queue.enqueue(docInput);
    await queue.markAwaitingDecision("id-1");
    await queue.approveOverwrite("id-1");
    const [item] = queue.items();
    expect(item).toMatchObject({ overwrite: true });
    expect(item).not.toHaveProperty("awaitingDecision");
    expect(writes.at(-1)?.items[0]).not.toHaveProperty("awaitingDecision");
  });

  it("an unknown id is a no-op (the item may have been answered or dropped meanwhile)", async () => {
    const { queue, writes } = setup();
    await queue.markAwaitingDecision("nope");
    await queue.approveOverwrite("nope");
    expect(writes).toEqual([]);
  });

  it("a plain item carries neither field", async () => {
    const { queue } = setup();
    const item = await queue.enqueue({ url: "u", stage: "download", error: "x" });
    expect(item).not.toHaveProperty("awaitingDecision");
    expect(item).not.toHaveProperty("overwrite");
  });
});
