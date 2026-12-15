import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DeliveryAction,
  type FicMeta,
  type MetaResult,
  messages,
} from "../fanfic/index.js";
import { dailyCheckMessages } from "../daily-check/index.js";
import { DownloadFailedError } from "../fanfic/downloader.js";
import { UploadFailedError } from "../kindle/index.js";
import { createSpool } from "../retry-queue/index.js";
import type { ResolvedConfig } from "../shared/index.js";
import { createDaemon, type Daemon } from "./daemon.js";

// End-to-end of feature 6 (T16): the real createDaemon, follows, daily check, pipeline, queue,
// spool and state files over a temp directory. Only FanFicFare (download and meta), the uploader,
// removeFromKindle, the clock/timers and Telegram's notify are faked; AO3 is never reached.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 0, 1, 13, 0); // 13:00 UTC: the 12:00 check is due at startup
const REMOTE_PATH = "/mnt/us/documents/";
const link = (id: string) => `https://archiveofourown.org/works/${id}`;

let root: string;
let cfg: ResolvedConfig;
let daemons: Daemon[];

type Owner = { text: string; action: DeliveryAction };
type Remote = Record<string, MetaResult>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
  daemons = [];
  root = await mkdtemp(join(tmpdir(), "bookcarrier-dc-e2e-"));
  cfg = {
    telegramToken: "1:x",
    ownerId: 42,
    kindleUser: "root",
    kindleHost: "h",
    sshKeyPath: "/k",
    downloadTimeoutMs: 1000,
    uploadTimeoutMs: 1000,
    sshConnectTimeoutSec: 1,
    kindlePort: 2222,
    remotePath: REMOTE_PATH,
    queuePath: join(root, "q.json"),
    followsPath: join(root, "f.json"),
    spoolDir: join(root, "spool"),
    giveUpAfterMs: 7 * DAY,
    retryBackoffMinutes: [60],
    deferredRetryMs: 2 * 60 * MIN,
    deferredGiveUpAfterMs: 30 * DAY, kindleRetryMs: 1_800_000,
    dailyCheckTime: "12:00",
    dailyCheckPauseMs: 0,
    dailyCheckStatePath: join(root, "dc.json"),
    configWarnings: [],
    documentFolders: new Map([["epub", REMOTE_PATH]]),
  } as ResolvedConfig;
});

afterEach(async () => {
  for (const d of daemons) d.stop();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

const meta = (id: string, chapters: number, status: FicMeta["status"] = "in-progress"): MetaResult => ({
  kind: "meta",
  meta: { workId: id, url: link(id), title: `T${id}`, author: "A", chapters, status },
});

async function seedFollows(fics: { id: string; chapters: number; remoteFile?: string }[]): Promise<void> {
  const followed = fics.map((f) => ({
    workId: f.id,
    url: link(f.id),
    title: `T${f.id}`,
    author: "A",
    chapters: f.chapters,
    status: "in-progress",
    followedAt: 1,
    updatedAt: 2,
    ...(f.remoteFile !== undefined && { remoteFile: f.remoteFile }),
  }));
  await writeFile(cfg.followsPath, JSON.stringify({ version: 1, followed, recent: [] }));
}

/**
 * One boot of the daemon over the temp files; `remote` is what AO3 "says", `world.kindleUp` the Kindle,
 * `world.ao3Up` whether a download succeeds (a failed one is not recorded in `downloadCalls`).
 */
function world(remote: Remote) {
  const w = {
    remote,
    kindleUp: false,
    ao3Up: true,
    owner: [] as Owner[],
    metaCalls: [] as string[],
    downloadCalls: [] as string[],
    uploads: [] as string[],
    removed: [] as string[],
    fetchMeta: vi.fn(async (_url: string, _dir: string, opts: { workId: string }): Promise<MetaResult> => {
      w.metaCalls.push(opts.workId);
      return w.remote[opts.workId] ?? { kind: "unusable", reason: "no fake" };
    }),
    download: vi.fn(async (_url: string, dir: string, opts: { workId?: string }) => {
      const id = opts.workId!;
      if (!w.ao3Up) throw new DownloadFailedError("timeout", "fanficfare timed out");
      w.downloadCalls.push(id);
      const file = `T${id}-v${w.downloadCalls.length}.epub`;
      await writeFile(join(dir, file), "epub");
      const remote = w.remote[id];
      const fic = remote?.kind === "meta" ? { ...remote.meta, remoteFile: file } : undefined;
      return { filePath: join(dir, file), title: `T${id}`, meta: fic };
    }),
    upload: vi.fn(async (path: string) => {
      if (!w.kindleUp) throw new UploadFailedError("exit-code", "Host is down", "Host is down");
      w.uploads.push(path.split("/").at(-1)!);
    }),
    removeFromKindle: vi.fn(async (path: string) => {
      w.removed.push(path);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    daemon: undefined as unknown as Daemon,
  };
  return w;
}
type World = ReturnType<typeof world>;

async function boot(w: World): Promise<Daemon> {
  const daemon = await createDaemon(cfg, {
    logger: w.logger,
    notify: async (text, action) => {
      w.owner.push({ text, action });
    },
    download: w.download as never,
    upload: w.upload as never,
    fetchMeta: w.fetchMeta as never,
    removeFromKindle: w.removeFromKindle as never,
  });
  daemons.push(daemon);
  w.daemon = daemon;
  daemon.start();
  return daemon;
}

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const dcState = () => readJson(cfg.dailyCheckStatePath);
const followed = async () => (await readJson(cfg.followsPath)).followed as FicMeta[];

/** The check's run is over: its wake-up timer is armed again and `remaining` is empty or waiting for a retry. */
async function idle(w: World): Promise<void> {
  await vi.waitFor(() => expect(w.daemon.dailyCheck!.nextWakeAt()).toBeDefined());
}

/** Jumps a day ahead (as a sleeping Mac would) and lets the next wake-up start that day's check. */
async function nextDay(w: World): Promise<void> {
  vi.setSystemTime(Date.now() + DAY);
  await vi.advanceTimersByTimeAsync(15 * MIN);
  await idle(w);
}

describe("e2e daily check (feature 6)", () => {
  it("R6.2, R6.4, R6.7, R10.1; criteria 8, 9, 28, 30: a grown fic with the Kindle down is enqueued once, skipped by the next check, delivered when the Kindle is back", async () => {
    await seedFollows([{ id: "1", chapters: 12 }]);
    const w = world({ "1": meta("1", 14) });
    await boot(w);
    await vi.waitFor(() => expect(w.daemon.queue.items()).toHaveLength(1));
    await idle(w);
    const item = w.daemon.queue.items()[0]!;
    expect(item).toMatchObject({ stage: "upload", updateFrom: 12, updateTo: 14 });
    expect(w.owner.map((o) => o.text)).toEqual([messages.queuedUpload("T1", "Host is down")]);
    expect((await followed())[0]!.chapters).toBe(12);
    expect(w.metaCalls).toEqual(["1"]);

    // the next check reads AO3's count (S7) but finds nothing newer than the queued copy: nothing enqueued again
    await nextDay(w);
    expect(w.metaCalls).toEqual(["1", "1"]);
    expect(w.downloadCalls).toEqual(["1"]);
    expect(w.daemon.queue.items()).toHaveLength(1);
    expect(w.owner).toHaveLength(1);

    // the Kindle comes back: the queue delivers it and the owner gets the new-chapters message
    w.kindleUp = true;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    await vi.waitFor(() =>
      expect(w.owner.at(-1)).toEqual({ text: messages.deliveredNewChapters("T1", 2), action: { action: "unfollow", workId: "1" } }),
    );
    await vi.waitFor(async () => expect((await followed())[0]!.chapters).toBe(14));
    expect(w.daemon.queue.items()).toEqual([]);
    expect(w.owner).toHaveLength(2);
  });

  it("kindle-wait-queue S7: a fic that grows while its copy waits for the Kindle replaces it: one item, full range, one delivery message", async () => {
    await seedFollows([{ id: "1", chapters: 12 }]);
    const w = world({ "1": meta("1", 14) });
    await boot(w);
    await vi.waitFor(() => expect(w.daemon.queue.items()).toHaveLength(1));
    await idle(w);
    const first = w.daemon.queue.items()[0]!;

    w.remote["1"] = meta("1", 17);
    await nextDay(w);
    const items = w.daemon.queue.items();
    expect(items).toHaveLength(1);
    expect(items[0]!.id).not.toBe(first.id);
    expect(items[0]).toMatchObject({ stage: "upload", updateFrom: 12, updateTo: 17 });
    expect(w.owner).toHaveLength(1); // only the first enqueue notice
    expect(await readdir(cfg.spoolDir)).toEqual([items[0]!.id]);

    w.kindleUp = true;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    await vi.waitFor(() =>
      expect(w.owner.at(-1)).toEqual({ text: messages.deliveredNewChapters("T1", 5), action: { action: "unfollow", workId: "1" } }),
    );
    expect(w.owner).toHaveLength(2);
    expect(w.daemon.queue.items()).toEqual([]);
    expect(w.uploads).toHaveLength(1);
  });

  it("R6.8; criteria 25, 31: an update the queue gave up on is not enqueued again at the same count, and is at a higher one", async () => {
    cfg = { ...cfg, giveUpAfterMs: 30 * MIN, retryBackoffMinutes: [10] };
    // Only a download gives up: a book in hand waits for the Kindle with no limit (kindle-wait-queue S1).
    await seedFollows([{ id: "1", chapters: 12 }]);
    const w = world({ "1": meta("1", 14) });
    w.ao3Up = false;
    await boot(w);
    await vi.waitFor(() => expect(w.daemon.queue.items()).toHaveLength(1));
    await idle(w);
    for (let i = 0; i < 6 && w.daemon.queue.items().length > 0; i++) {
      await vi.advanceTimersByTimeAsync(10 * MIN);
      await vi.waitFor(() => expect(w.daemon.scheduler.nextWakeAt() !== undefined || w.daemon.queue.items().length === 0).toBe(true));
    }
    await vi.waitFor(() => expect(w.daemon.queue.items()).toEqual([]));
    await vi.waitFor(async () => expect((await dcState()).gaveUp).toEqual({ "1": 14 }));
    expect(w.owner.map((o) => o.text)).toEqual([
      messages.queuedDownload("fanficfare timed out", 30),
      expect.stringContaining("I gave up on"),
    ]);
    const ownerBefore = w.owner.length;

    // the same count the next day: nothing downloaded, enqueued or sent
    w.ao3Up = true;
    await nextDay(w);
    expect(w.metaCalls).toEqual(["1", "1"]);
    expect(w.downloadCalls).toEqual([]);
    expect(w.daemon.queue.items()).toEqual([]);
    expect(w.owner).toHaveLength(ownerBefore);
    expect((await dcState()).gaveUp).toEqual({ "1": 14 });
    expect((await dcState()).remaining).toEqual([]);

    // a higher count is delivered like any update and clears the record
    w.remote["1"] = meta("1", 15);
    w.kindleUp = true;
    await nextDay(w);
    await vi.waitFor(() =>
      expect(w.owner.at(-1)).toEqual({ text: messages.deliveredNewChapters("T1", 3), action: { action: "unfollow", workId: "1" } }),
    );
    await vi.waitFor(async () => expect((await dcState()).gaveUp).toEqual({}));
    expect((await followed())[0]!.chapters).toBe(15);
  });

  it("R6.8; criterion 31: a manual link the queue gave up on leaves no record and is checked normally the next day", async () => {
    cfg = { ...cfg, giveUpAfterMs: 30 * MIN, retryBackoffMinutes: [10] };
    await seedFollows([{ id: "2", chapters: 12 }]);
    const w = world({ "2": meta("2", 12) });
    await boot(w);
    await idle(w); // the first check finds nothing
    const replies: string[] = [];
    w.ao3Up = false; // only a download gives up (kindle-wait-queue S1)
    await w.daemon.pipeline.handle(link("2"), async (text) => {
      replies.push(text);
    });
    expect(w.daemon.queue.items()).toHaveLength(1);
    for (let i = 0; i < 6 && w.daemon.queue.items().length > 0; i++) {
      await vi.advanceTimersByTimeAsync(10 * MIN);
      await vi.waitFor(() => expect(w.daemon.scheduler.nextWakeAt() !== undefined || w.daemon.queue.items().length === 0).toBe(true));
    }
    await vi.waitFor(() => expect(w.daemon.queue.items()).toEqual([]));
    await vi.waitFor(() => expect(w.owner.at(-1)?.text).toContain("I gave up on")); // retries notify the owner, not the original reply
    expect(replies).toHaveLength(2); // ack + the queued notice
    expect((await dcState()).gaveUp).toEqual({});

    w.remote["2"] = meta("2", 13);
    w.kindleUp = true;
    w.ao3Up = true;
    const downloadsBefore = w.downloadCalls.length;
    await nextDay(w);
    await vi.waitFor(() =>
      expect(w.owner.at(-1)).toEqual({ text: messages.deliveredNewChapters("T2", 1), action: { action: "unfollow", workId: "2" } }),
    );
    expect(w.downloadCalls).toHaveLength(downloadsBefore + 1);
    expect((await followed())[0]!.chapters).toBe(13);
  });

  it("R5.8; criterion 22: a replacement with the Kindle down is enqueued with `replaces`; its retry uploads, deletes the old file once and sends the normal message", async () => {
    await seedFollows([{ id: "1", chapters: 12, remoteFile: "old.epub" }]);
    const w = world({ "1": meta("1", 10) });
    await boot(w);
    await vi.waitFor(() => expect(w.daemon.queue.items()).toHaveLength(1));
    await idle(w);
    expect(w.daemon.queue.items()[0]).toMatchObject({ updateFrom: 12, updateTo: 10, replaces: "old.epub" });
    expect(w.removed).toEqual([]); // nothing is deleted before the new file is on the Kindle
    expect((await followed())[0]).toMatchObject({ chapters: 12, remoteFile: "old.epub" });

    w.kindleUp = true;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    await vi.waitFor(() =>
      expect(w.owner.at(-1)).toEqual({ text: messages.deliveredFollowUpdated("T1", 10), action: { action: "unfollow", workId: "1" } }),
    );
    expect(w.removed).toEqual([`${REMOTE_PATH}old.epub`]);
    expect(w.uploads).toEqual(["T1-v1.epub"]);
    await vi.waitFor(async () => expect((await followed())[0]).toMatchObject({ chapters: 10, remoteFile: "T1-v1.epub" }));
  });

  it("R8; criterion 29: a deleted work with a queue item and spool files clears the item, the spool, the follow and the state, with no Kindle call", async () => {
    await seedFollows([{ id: "1", chapters: 12 }]);
    await writeFile(
      cfg.dailyCheckStatePath,
      JSON.stringify({ version: 1, lastCheckAt: T0 - DAY, remaining: [], gaveUp: { "1": 14 } }),
    );
    const w = world({ "1": { kind: "gone" } });
    // a manual link's item appears between the guard and the result (the only way both can exist)
    w.fetchMeta.mockImplementationOnce(async (_url, _dir, opts) => {
      w.metaCalls.push(opts.workId);
      const dir = await createSpool(cfg.spoolDir).prepare("raced");
      const epubPath = join(dir, "T1.epub");
      await writeFile(epubPath, "epub");
      await w.daemon.queue.enqueue({ id: "raced", url: link("1"), stage: "upload", epubPath, title: "T1", error: "Host is down" });
      return { kind: "gone" };
    });
    await boot(w);
    await vi.waitFor(async () => expect(await followed()).toEqual([]));
    await idle(w);
    expect(w.daemon.queue.items()).toEqual([]);
    expect(await readdir(cfg.spoolDir)).toEqual([]);
    expect(await dcState()).toMatchObject({ remaining: [], gaveUp: {} });
    expect(w.owner).toEqual([{ text: dailyCheckMessages.noLongerOnAo3("T1"), action: undefined }]);
    expect(w.upload).not.toHaveBeenCalled();
    expect(w.removeFromKindle).not.toHaveBeenCalled();
    expect(w.downloadCalls).toEqual([]);
  });

  it("R9; criteria 14, 15: a 429 on fic 2 of 5 stops the check, and a restart resumes from the stored list", async () => {
    cfg = { ...cfg, deferredRetryMs: 20 * MIN };
    await seedFollows(["1", "2", "3", "4", "5"].map((id) => ({ id, chapters: 5 })));
    const unchanged: Remote = Object.fromEntries(["1", "2", "3", "4", "5"].map((id) => [id, meta(id, 5)]));
    const a = world({ ...unchanged, "2": { kind: "failed", failure: "rate-limited", detail: "429" } });
    await boot(a);
    await vi.waitFor(async () => expect((await dcState()).remaining).toEqual(["2", "3", "4", "5"]));
    await idle(a);
    const stopped = await dcState();
    expect(a.metaCalls).toEqual(["1", "2"]);
    expect(stopped.retryAt).toBeGreaterThanOrEqual(T0 + 20 * MIN);
    expect(stopped.retryAt).toBeLessThan(T0 + 21 * MIN);
    expect(a.owner).toEqual([]);
    expect(a.logger.warn).toHaveBeenCalledWith("daily check interrupted", expect.objectContaining({ workId: "2" }));
    a.daemon.stop();

    // restart: the same day, so no new check; the stored list is resumed at its retry time
    const b = world(unchanged);
    await boot(b);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.metaCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    await vi.waitFor(async () => expect((await dcState()).remaining).toEqual([]));
    expect(b.metaCalls).toEqual(["2", "3", "4", "5"]);
    expect((await dcState()).retryAt).toBeUndefined();
    expect(b.owner).toEqual([]);
  });

  it("R11.1; criterion 10: over a full day the owner receives only the listed messages", async () => {
    await seedFollows([
      { id: "1", chapters: 12 }, // grows, Kindle down, then delivered
      { id: "2", chapters: 5 }, // found complete → unfollowed
      { id: "3", chapters: 7 }, // unchanged
      { id: "4", chapters: 3 }, // deleted from AO3
      { id: "5", chapters: 9 }, // login page: unusable
    ]);
    const w = world({
      "1": meta("1", 14),
      "2": meta("2", 5, "completed"),
      "3": meta("3", 7),
      "4": { kind: "gone" },
      "5": { kind: "unusable", reason: "Adult check required" },
    });
    await boot(w);
    await vi.waitFor(async () => expect((await followed()).map((f) => f.workId)).toEqual(["1", "3", "5"]));
    await idle(w);
    expect(w.owner.map((o) => o.text)).toEqual([
      messages.queuedUpload("T1", "Host is down"),
      dailyCheckMessages.completeUnfollowed("T2"),
      dailyCheckMessages.noLongerOnAo3("T4"),
    ]);

    w.kindleUp = true;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    await vi.waitFor(() => expect(w.owner).toHaveLength(4));
    expect(w.owner[3]).toEqual({ text: messages.deliveredNewChapters("T1", 2), action: { action: "unfollow", workId: "1" } });

    // next day: nothing changed (and fic 5 stays unusable) → nothing sent
    w.remote["1"] = meta("1", 14);
    await nextDay(w);
    expect(w.metaCalls.slice(-3)).toEqual(["1", "3", "5"]);
    // the day after, AO3 answers 429 on fic 3 → interrupted, still nothing sent
    w.remote["3"] = { kind: "failed", failure: "rate-limited", detail: "429" };
    await nextDay(w);
    await vi.waitFor(async () => expect((await dcState()).remaining).toEqual(["3", "5"]));
    expect(w.owner).toHaveLength(4);
    expect(w.upload).toHaveBeenCalledTimes(2); // the failed upload and the retry: nothing else touched the Kindle
    expect(w.removeFromKindle).not.toHaveBeenCalled();
  });
});
