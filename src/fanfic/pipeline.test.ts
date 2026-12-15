import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import { createBot } from "../telegram/index.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPipeline, regularFileExists, type PipelineDeps, type RequestConfig } from "./pipeline.js";
import type { Logger, ResolvedConfig } from "../shared/index.js";
import type { FicMeta } from "./fic-meta.js";
import type { MetaResult } from "./meta-check.js";
import type { DeliveryOutcome } from "../follows/index.js";
import {
  DownloadFailedError,
  DownloadLaunchError,
  type DownloadResult,
} from "./downloader.js";
import { messages } from "./messages.js";
import { messages as documentMessages } from "../documents/index.js";
import { createQueue, type Queue, type QueueItem, type QueueState } from "../retry-queue/index.js";
import { UploadConfigError, UploadFailedError } from "../kindle/index.js";

const MIN = 60_000;

const config: RequestConfig = {
  downloadTimeoutMs: 123_000,
  uploadTimeoutMs: 45_000,
  sshConnectTimeoutSec: 7,
  kindlePort: 2222,
  remotePath: "/mnt/us/documents/books/AO3/",
  sshKeyPath: "/keys/kindle",
  kindleUser: "root",
  kindleHost: "192.168.1.50",
  giveUpAfterMs: 30 * MIN,
  retryBackoffMinutes: [1, 2, 4, 8, 15],
  deferredRetryMs: 7_200_000,
  deferredGiveUpAfterMs: 86_400_000,
};

const LINK = "https://archiveofourown.org/works/65164981";
const SPOOL = "/spool";
const ITEM_DIR = `${SPOOL}/req-1`;
const RESULT: DownloadResult = { filePath: `${ITEM_DIR}/65164981-Title.epub`, title: "Title" };

const TRANSIENT_DOWNLOAD = new DownloadFailedError(
  "exit-code",
  "fanficfare exited with code 1: HTTP Error 429: Too Many Requests",
  "HTTP Error 429: Too Many Requests",
);
const UNAVAILABLE_DOWNLOAD = new DownloadFailedError(
  "exit-code",
  "fanficfare exited with code 1: HTTP Error 503: Service Unavailable",
  "Traceback (most recent call last):\nHTTP Error 503: Service Unavailable",
);
const PERMANENT_DOWNLOAD = new DownloadFailedError(
  "exit-code",
  "fanficfare exited with code 1: Story does not exist",
  "StoryDoesNotExist: Story does not exist",
);
const TIMEOUT_DOWNLOAD = new DownloadFailedError("timeout", "fanficfare timed out after 600s");
const HOUR = 60 * MIN;
const UNREACHABLE = new UploadFailedError("exit-code", "scp exited with code 255: Host is down");
const BROKEN_KEY = new UploadConfigError("key-missing", "SSH key not found: /keys/kindle");

const CHECK_META: FicMeta = {
  workId: "65164981",
  url: LINK,
  title: "Title",
  author: "A",
  chapters: 4,
  status: "in-progress",
};

function silentLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/**
 * Fake deps that record the order of everything that happens in one shared `events` list. The queue
 * is the real one, over an in-memory store, so tests assert on what would be persisted.
 */
function setup(overrides: Partial<PipelineDeps> = {}, opts: { initial?: QueueItem[]; now?: () => number } = {}) {
  const events: string[] = [];
  const replies: string[] = [];
  const notices: string[] = [];
  const writes: QueueState[] = [];
  const logger = silentLogger();
  let ids = 0;
  const queue: Queue = createQueue({
    store: {
      read: async () => ({ state: { version: 1, items: [] } }),
      write: async (state) => {
        writes.push(structuredClone(state));
      },
    },
    initial: opts.initial ?? [],
    backoffMs: config.retryBackoffMinutes.map((m) => m * MIN),
    giveUpAfterMs: config.giveUpAfterMs,
    deferredRetryMs: config.deferredRetryMs,
    deferredGiveUpAfterMs: config.deferredGiveUpAfterMs,
    now: opts.now ?? (() => 0),
  });
  const deps: PipelineDeps = {
    download: vi.fn(async (url: string, outDir: string) => {
      events.push(`download ${url} -> ${outDir}`);
      return RESULT;
    }),
    upload: vi.fn(async (path: string) => {
      events.push(`upload ${path}`);
    }),
    spool: {
      prepare: vi.fn(async (id: string) => {
        events.push(`prepare ${id}`);
        return `${SPOOL}/${id}`;
      }),
      discard: vi.fn(async (id: string) => {
        events.push(`discard ${id}`);
      }),
    },
    queue,
    newId: () => `req-${++ids}`,
    logger,
    now: opts.now ?? (() => 0),
    // The tests use fake spool paths: every saved copy "exists" unless a test says otherwise.
    savedCopyExists: async () => true,
    follows: { onDelivered: async () => ({ kind: "none" }) },
    removeFromKindle: vi.fn(async (path: string) => {
      events.push(`remove ${path}`);
    }),
    fetchMeta: vi.fn(async (url: string, outDir: string): Promise<MetaResult> => {
      events.push(`fetchMeta ${url} -> ${outDir}`);
      return { kind: "meta", meta: CHECK_META };
    }),
    ...overrides,
  };
  const pipeline = createPipeline(config, deps);
  const reply = async (text: string) => {
    replies.push(text);
    events.push(`reply ${text}`);
  };
  const notify = async (text: string) => {
    notices.push(text);
    events.push(`notify ${text}`);
  };
  const handle = (text: string) => pipeline.handle(text, reply);
  return { deps, pipeline, handle, reply, notify, events, replies, notices, writes, logger, queue };
}

const queued = (overrides: Partial<QueueItem>): QueueItem => ({
  id: "q-1",
  url: LINK,
  stage: "upload",
  epubPath: `${SPOOL}/q-1/65164981-Title.epub`,
  title: "Title",
  attempts: 0,
  firstQueuedAt: 0,
  nextAttemptAt: 1 * MIN,
  lastError: "Host is down",
  ...overrides,
});

describe("request flow — success (R2.1, R5.4 of feature 1)", () => {
  it("acknowledges, downloads INTO THE SPOOL, uploads, confirms with the title, then cleans the spool", async () => {
    const { handle, events, writes } = setup();
    await handle(LINK);
    expect(events).toEqual([
      `reply ${messages.ack}`,
      "prepare req-1",
      `download ${LINK} -> ${ITEM_DIR}`,
      `upload ${RESULT.filePath}`,
      `reply ${messages.delivered("Title")}`,
      "discard req-1",
    ]);
    expect(writes).toEqual([]);
  });

  it("works with the real Android share text (title line + URL)", async () => {
    const { handle, deps } = setup();
    await handle(
      "Rio, Rio - carsynmerrill (onthepitch) - Agatha All Along (TV) [Archive of Our Own]\n" +
        "https://archiveofourown.org/works/61265059",
    );
    expect(deps.download).toHaveBeenCalledWith(
      "https://archiveofourown.org/works/61265059",
      expect.any(String),
      expect.anything(),
    );
  });
});

describe("request flow — what each step receives", () => {
  it("the downloader gets the CANONICAL url and the item's spool directory", async () => {
    const { handle, deps } = setup();
    await handle(`look: https://www.archiveofourown.org/works/65164981/chapters/9?view_adult=true#top`);
    expect(deps.download).toHaveBeenCalledWith(LINK, ITEM_DIR, {
      timeoutMs: 123_000,
      workId: "65164981",
    });
  });

  it("the uploader gets the downloaded file and the options mapped from config", async () => {
    const { handle, deps } = setup();
    await handle(LINK);
    expect(deps.upload).toHaveBeenCalledWith(RESULT.filePath, {
      sshKeyPath: "/keys/kindle",
      kindleUser: "root",
      kindleHost: "192.168.1.50",
      port: 2222,
      remotePath: "/mnt/us/documents/books/AO3/",
      connectTimeoutSec: 7,
      timeoutMs: 45_000,
    });
  });
});

describe("request flow — chapter metadata (feature 5, R2.3, R2.5)", () => {
  const META: FicMeta = {
    workId: "65164981",
    url: LINK,
    title: "Title",
    author: "A",
    chapters: 4,
    status: "in-progress",
  };

  it("a download whose upload failed transiently is enqueued with its meta", async () => {
    const { handle, queue } = setup({
      download: vi.fn(async () => ({ ...RESULT, meta: META })),
      upload: vi.fn().mockRejectedValue(UNREACHABLE),
    });
    await handle(LINK);
    expect(queue.items()[0]?.meta).toEqual(META);
  });

  const { epubPath: _e, title: _t, ...rest } = queued({ stage: "download" });
  const downloadStageItem: QueueItem = rest;

  it("a retried download is promoted with the download's meta and the work id is derived from the item URL", async () => {
    const download = vi.fn(async () => ({ ...RESULT, meta: META }));
    const { pipeline, notify, queue } = setup(
      { download, upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [downloadStageItem] },
    );
    await pipeline.processDue(queue.items(), notify);
    expect(queue.items()[0]).toMatchObject({ stage: "upload", meta: META });
    expect(download).toHaveBeenCalledWith(
      downloadStageItem.url,
      expect.any(String),
      expect.objectContaining({ workId: "65164981" }),
    );
  });

  it("a deferred item promoted on a retry carries its meta and drops deferred (#7, kindle-wait-queue T4)", async () => {
    const { pipeline, notify, queue } = setup(
      { download: vi.fn(async () => ({ ...RESULT, meta: META })), upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [{ ...downloadStageItem, deferred: true }] },
    );
    await pipeline.processDue(queue.items(), notify);
    expect(queue.items()[0]).toMatchObject({ stage: "upload", meta: META });
    expect(queue.items()[0]?.deferred).toBeUndefined();
  });

  it("a link deferred straight away (cooldown) is enqueued without meta and not downloaded", async () => {
    const { handle, queue, deps } = setup(
      {},
      { initial: [{ ...downloadStageItem, id: "q-0", deferred: true, nextAttemptAt: 2 * HOUR }] },
    );
    await handle(LINK);
    expect(deps.download).not.toHaveBeenCalled();
    const added = queue.items().find((i) => i.id === "req-1");
    expect(added).toMatchObject({ deferred: true, stage: "download" });
    expect(added?.meta).toBeUndefined();
  });

  it("a metaWarning from the downloader is logged with the work id and the delivery still happens", async () => {
    const { handle, logger, replies } = setup({
      download: vi.fn(async () => ({ ...RESULT, metaWarning: "no chapter metadata for work 65164981: x" })),
    });
    await handle(LINK);
    expect(logger.warn).toHaveBeenCalledWith(
      "no chapter metadata for work 65164981: x",
      expect.objectContaining({ workId: "65164981" }),
    );
    expect(replies.at(-1)).toBe(messages.delivered("Title"));
  });
});

describe("request flow — links that are not accepted", () => {
  it.each(["hello", "https://example.com/works/1", ""])(
    "%j → 'not recognized', no acknowledgement, nothing is run",
    async (text) => {
      const { handle, replies, deps } = setup();
      await handle(text);
      expect(replies).toEqual([messages.noLink]);
      expect(deps.spool.prepare).not.toHaveBeenCalled();
      expect(deps.download).not.toHaveBeenCalled();
    },
  );

  it("an AO3 link that is not a work → 'not supported yet', nothing is run", async () => {
    const { handle, replies, deps } = setup();
    await handle("https://archiveofourown.org/series/456");
    expect(replies).toEqual([messages.unsupportedLink]);
    expect(deps.download).not.toHaveBeenCalled();
  });
});

describe("enqueueing (R1, R6.1)", () => {
  it("transient download failure → enqueued at stage download and notified ONCE (R1.1, R6.1, acceptance 5)", async () => {
    const { handle, replies, queue, writes, deps } = setup({
      download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD),
    });
    await handle(LINK);
    expect(queue.items()).toEqual([
      {
        id: "req-1",
        url: LINK,
        stage: "download",
        attempts: 0,
        firstQueuedAt: 0,
        nextAttemptAt: 1 * MIN,
        lastError: TRANSIENT_DOWNLOAD.message,
      },
    ]);
    expect(writes).toHaveLength(1);
    expect(replies).toEqual([messages.ack, messages.queuedDownload(TRANSIENT_DOWNLOAD.message, 30)]);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("permanent download failure → NOT enqueued, the error is reported as in feature 1 (R1.2)", async () => {
    const { handle, replies, queue, writes, events } = setup({
      download: vi.fn().mockRejectedValue(PERMANENT_DOWNLOAD),
    });
    await handle(LINK);
    expect(queue.items()).toEqual([]);
    expect(writes).toEqual([]);
    expect(replies.at(-1)).toBe(messages.downloadFailed(PERMANENT_DOWNLOAD.message));
    expect(events.at(-1)).toBe("discard req-1");
  });

  it("FanFicFare cannot be launched → its own message, not enqueued", async () => {
    const { handle, replies, queue } = setup({
      download: vi
        .fn()
        .mockRejectedValue(new DownloadLaunchError("fanficfare", new Error("spawn fanficfare ENOENT"))),
    });
    await handle(LINK);
    expect(replies.at(-1)).toContain("couldn't start FanFicFare");
    expect(queue.items()).toEqual([]);
  });

  it("transient upload failure → enqueued at stage upload KEEPING the EPUB (R1.3, acceptance 1)", async () => {
    const { handle, replies, queue, deps } = setup({ upload: vi.fn().mockRejectedValue(UNREACHABLE) });
    await handle(LINK);
    expect(queue.items()).toEqual([
      expect.objectContaining({
        id: "req-1",
        stage: "upload",
        epubPath: RESULT.filePath,
        title: "Title",
        lastError: UNREACHABLE.message,
      }),
    ]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
    expect(replies).toEqual([messages.ack, messages.queuedUpload("Title", UNREACHABLE.message)]);
    // kindle-wait-queue S3: no "up to 30 minutes" promise for a book already in hand.
    expect(replies[1]).toBe(
      `I downloaded “Title” but couldn't send it to your Kindle (${UNREACHABLE.message}). ` +
        "I'll keep it and retry until the Kindle is awake and on the Wi-Fi.",
    );
  });

  it("permanent upload failure (broken config) → NOT enqueued, configuration message (R1.4, acceptance 6)", async () => {
    const { handle, replies, queue, deps } = setup({ upload: vi.fn().mockRejectedValue(BROKEN_KEY) });
    await handle(LINK);
    expect(queue.items()).toEqual([]);
    expect(replies.at(-1)).toBe(messages.uploadConfig(BROKEN_KEY.message));
    expect(deps.spool.discard).toHaveBeenCalledWith("req-1");
  });

  it("if persisting the enqueue fails, the owner gets the plain failure message and the spool is cleaned", async () => {
    const { handle, replies, logger, deps } = setup({
      upload: vi.fn().mockRejectedValue(UNREACHABLE),
      queue: {
        enqueue: vi.fn().mockRejectedValue(new Error("ENOSPC")),
        promoteToUpload: vi.fn(),
        recordFailure: vi.fn(),
        remove: vi.fn(),
        markAwaitingDecision: vi.fn(),
        approveOverwrite: vi.fn(),
        items: vi.fn(() => []),
        cooldownUntil: vi.fn(() => undefined),
      },
    });
    await handle(LINK);
    expect(replies.at(-1)).toBe(messages.sendFailed("Title", UNREACHABLE.message));
    expect(logger.error).toHaveBeenCalledWith("could not enqueue", expect.anything());
    expect(deps.spool.discard).toHaveBeenCalledWith("req-1");
  });

  it("an unexpected error → generic message with no details, logged, not enqueued", async () => {
    const boom = new TypeError("secret internal detail at /Users/x/y.ts:12");
    const { handle, replies, logger, queue } = setup({ download: vi.fn().mockRejectedValue(boom) });
    await handle(LINK);
    expect(replies.at(-1)).toBe(messages.unexpected);
    expect(replies.join("\n")).not.toContain("secret");
    expect(logger.error).toHaveBeenCalledWith("request failed", expect.objectContaining({ error: boom }));
    expect(queue.items()).toEqual([]);
  });

  it("a failing spool directory → generic message, nothing downloaded", async () => {
    const { handle, replies, deps } = setup({
      spool: { prepare: vi.fn().mockRejectedValue(new Error("EACCES")), discard: vi.fn(async () => {}) },
    });
    await handle(LINK);
    expect(replies.at(-1)).toBe(messages.unexpected);
    expect(deps.download).not.toHaveBeenCalled();
  });

  it("the subprocess's stderr goes to the log, never to the owner", async () => {
    const { handle, replies, logger } = setup({ download: vi.fn().mockRejectedValue(UNAVAILABLE_DOWNLOAD) });
    await handle(LINK);
    expect(replies.join("\n")).not.toContain(UNAVAILABLE_DOWNLOAD.stderr);
    expect(logger.error).toHaveBeenCalledWith(
      "request failed",
      expect.objectContaining({ error: UNAVAILABLE_DOWNLOAD, stderr: UNAVAILABLE_DOWNLOAD.stderr }),
    );
  });

  it("a 429 is logged as one WARN line: download failed -> 429 Client Error: Too Many Requests", async () => {
    const { handle, logger } = setup({ download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) });
    await handle(LINK);
    expect(logger.warn).toHaveBeenCalledWith("download failed -> 429 Client Error: Too Many Requests", {
      workId: "65164981",
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("a retried 429 is logged as one WARN line: download failed -> 429 Client Error: Too Many Requests", async () => {
    const item = queued({ stage: "download", lastError: TRANSIENT_DOWNLOAD.message });
    delete item.title;
    delete item.epubPath;
    const { pipeline, notify, logger } = setup(
      { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(logger.warn).toHaveBeenCalledWith("download failed -> 429 Client Error: Too Many Requests", {
      workId: "65164981",
    });
    expect(logger.warn).not.toHaveBeenCalledWith("retry failed", expect.anything());
  });

  it("a failure cleaning the spool is logged and does not change the outcome", async () => {
    const { handle, replies, logger } = setup({
      spool: {
        prepare: vi.fn(async () => ITEM_DIR),
        discard: vi.fn().mockRejectedValue(new Error("EBUSY")),
      },
    });
    await expect(handle(LINK)).resolves.toBeUndefined();
    expect(replies.at(-1)).toBe(messages.delivered("Title"));
    expect(logger.warn).toHaveBeenCalledWith("could not clean the spool", expect.anything());
  });

  it("if sending a message fails, it is logged and the fic is still delivered", async () => {
    const { pipeline, deps, logger } = setup();
    const failingReply = vi.fn().mockRejectedValue(new Error("Telegram is down"));
    await expect(pipeline.handle(LINK, failingReply)).resolves.toBeUndefined();
    expect(deps.upload).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("retries (R3, R4, R5.2, R6)", () => {
  it("successful retry of stage upload → only the upload runs, notifies with the title, cleans the spool (R3.1, R6.2, R5.2, acceptance 2)", async () => {
    const item = queued({});
    const { pipeline, notify, events, queue, deps } = setup({}, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(deps.download).not.toHaveBeenCalled();
    expect(events).toEqual([
      `upload ${item.epubPath}`,
      "discard q-1",
      `notify ${messages.delivered("Title")}`,
    ]);
    expect(queue.items()).toEqual([]);
  });

  it("failed intermediate retry → no notification, attempts and next time updated (R6.3, R3.3)", async () => {
    const item = queued({});
    const { pipeline, notify, notices, queue, deps } = setup(
      { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(notices).toEqual([]);
    expect(queue.items()).toEqual([
      expect.objectContaining({ attempts: 1, nextAttemptAt: 3 * MIN, lastError: UNREACHABLE.message }),
    ]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
  });

  it("give-up of a download → notifies with the last error, removes the item and cleans the spool (R4, R6.4, acceptance 3)", async () => {
    const item = queued({ stage: "download", attempts: 4, nextAttemptAt: 30 * MIN });
    delete item.epubPath;
    const { pipeline, notify, notices, queue, deps } = setup(
      { download: vi.fn().mockRejectedValue(TIMEOUT_DOWNLOAD) },
      { initial: [item], now: () => 30 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(notices).toEqual([messages.gaveUp("Title", TIMEOUT_DOWNLOAD.message, 30)]);
  });

  it("an upload past the ladder waits for the Kindle: kept with its spool, owner told once to check it (kindle-wait-queue S1–S3)", async () => {
    const item = queued({ attempts: 4, nextAttemptAt: 30 * MIN });
    const { pipeline, notify, notices, queue, deps } = setup(
      { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [item], now: () => 30 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([
      expect.objectContaining({ id: "q-1", waitingForKindle: true, nextAttemptAt: 60 * MIN }),
    ]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
    expect(notices).toEqual([messages.waitingForKindle("Title", 30 * MIN)]);
    expect(notices[0]).toBe(
      "I still can't reach your Kindle, so “Title” hasn't been sent yet. Please check that it's on, awake and on the Wi-Fi. " +
        "I'll try again in about 30 minutes and keep trying until it gets there.",
    );
  });

  it("a waiting upload that fails again is silent and kept 30 min later (kindle-wait-queue S2, S3)", async () => {
    const item = queued({ attempts: 9, nextAttemptAt: 3 * 24 * 60 * MIN, waitingForKindle: true });
    const at = 3 * 24 * 60 * MIN;
    const { pipeline, notify, notices, queue, deps } = setup(
      { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [item], now: () => at },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([expect.objectContaining({ id: "q-1", nextAttemptAt: at + 30 * MIN })]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it("a waiting upload delivered once the Kindle is back → removed, spool cleaned, delivery announced (kindle-wait-queue S2)", async () => {
    const item = queued({ attempts: 9, waitingForKindle: true });
    const { pipeline, notify, notices, queue, deps } = setup({}, { initial: [item], now: () => 2 * 60 * MIN });
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(notices).toEqual([messages.delivered("Title")]);
  });

  it("a download-stage item that gives up is named by its URL (no title yet)", async () => {
    const item = queued({ stage: "download", attempts: 4 });
    delete item.title;
    delete item.epubPath;
    const { pipeline, notify, notices } = setup(
      { download: vi.fn().mockRejectedValue(TIMEOUT_DOWNLOAD) },
      { initial: [item], now: () => 30 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(notices).toEqual([messages.gaveUp(LINK, TIMEOUT_DOWNLOAD.message, 30)]);
  });

  it("successful retry of stage download → promotes to upload and continues (R3.2, acceptance 5)", async () => {
    const item = queued({ stage: "download" });
    delete item.title;
    delete item.epubPath;
    const { pipeline, notify, events, writes, queue } = setup({}, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(events).toEqual([
      "prepare q-1",
      `download ${LINK} -> ${SPOOL}/q-1`,
      `upload ${RESULT.filePath}`,
      "discard q-1",
      `notify ${messages.delivered("Title")}`,
    ]);
    // the promotion was persisted before the upload, keeping the window's start
    expect(writes[0]?.items).toEqual([
      expect.objectContaining({ stage: "upload", epubPath: RESULT.filePath, title: "Title", firstQueuedAt: 0 }),
    ]);
    expect(queue.items()).toEqual([]);
  });

  it("download retry OK but upload fails → stays queued at stage upload, silently", async () => {
    const item = queued({ stage: "download" });
    delete item.title;
    delete item.epubPath;
    const { pipeline, notify, notices, queue } = setup(
      { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(notices).toEqual([]);
    expect(queue.items()).toEqual([
      expect.objectContaining({ stage: "upload", epubPath: RESULT.filePath, attempts: 1 }),
    ]);
  });

  it("a retry that hits a permanent error → removed, spool cleaned, owner told why", async () => {
    const item = queued({});
    const { pipeline, notify, notices, queue, deps } = setup(
      { upload: vi.fn().mockRejectedValue(BROKEN_KEY) },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(notices).toEqual([messages.uploadConfig(BROKEN_KEY.message)]);
  });

  it("processes every due item of the batch, one after the other", async () => {
    const a = queued({ id: "a", epubPath: "/spool/a/x.epub" });
    const b = queued({ id: "b", epubPath: "/spool/b/y.epub" });
    const { pipeline, notify, events } = setup({}, { initial: [a, b], now: () => 1 * MIN });
    await pipeline.processDue([a, b], notify);
    expect(events.filter((e) => e.startsWith("upload"))).toEqual([
      "upload /spool/a/x.epub",
      "upload /spool/b/y.epub",
    ]);
  });

  it("a failed notification does not stop the batch", async () => {
    const a = queued({ id: "a" });
    const b = queued({ id: "b" });
    const { pipeline, queue, logger } = setup({}, { initial: [a, b], now: () => 1 * MIN });
    await pipeline.processDue([a, b], vi.fn().mockRejectedValue(new Error("Telegram down")));
    expect(queue.items()).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("a retry never overlaps a request in progress: work runs one at a time", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const item = queued({});
    const { pipeline, notify } = setup(
      {
        download: vi.fn(async () => {
          order.push("download:start");
          await gate;
          order.push("download:end");
          return RESULT;
        }),
        upload: vi.fn(async (path: string) => {
          order.push(`upload ${path}`);
        }),
      },
      { initial: [item], now: () => 1 * MIN },
    );
    const request = pipeline.handle(LINK, async () => {});
    await vi.waitFor(() => expect(order).toContain("download:start"));
    const retry = pipeline.processDue([item], notify);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["download:start"]);
    release();
    await Promise.all([request, retry]);
    expect(order).toEqual([
      "download:start",
      "download:end",
      `upload ${RESULT.filePath}`,
      `upload ${item.epubPath}`,
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// The whole bot, fed with fake updates. No network: every Telegram API call is intercepted.
// ---------------------------------------------------------------------------------------------

const OWNER = 42;
const botConfig: ResolvedConfig = {
  telegramToken: "123:fake",
  ownerId: OWNER,
  kindleUser: "root",
  kindleHost: "192.168.1.50",
  sshKeyPath: "/keys/kindle",
  downloadTimeoutMs: 600_000,
  uploadTimeoutMs: 120_000,
  sshConnectTimeoutSec: 10,
  kindlePort: 2222,
  remotePath: "/mnt/us/documents/books/",
  queuePath: "/q/queue.json",
  followsPath: "/q/follows.json",
  spoolDir: SPOOL,
  giveUpAfterMs: 30 * MIN,
  retryBackoffMinutes: [1, 2, 4, 8, 15],
  deferredRetryMs: 7_200_000,
  deferredGiveUpAfterMs: 86_400_000, kindleRetryMs: 1_800_000,
  dailyCheckTime: "12:00",
  dailyCheckPauseMs: 0,
  dailyCheckStatePath: "/q/daily-check.json",
  configWarnings: [],
  documentFolders: new Map([
    ["epub", "/mnt/us/documents/books/"],
    ["mobi", "/mnt/us/documents/books/"],
    ["pdf", "/mnt/us/documents/books/"],
  ]),
};

const botInfo = {
  id: 1,
  is_bot: true as const,
  first_name: "Bookcarrier",
  username: "bookcarrier_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

function textUpdate(updateId: number, fromId: number, text: string): Update {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: fromId, type: "private", first_name: "T" },
      from: { id: fromId, is_bot: false, first_name: "T" },
      text,
    },
  };
}

/** Result of every fake API call; `never` is justified: the real type depends on the method and is never read. */
const ok = () => ({ ok: true as const, result: true as never });

describe("rate-limit deferral (S1–S6)", () => {
  const downloadItem = (overrides: Partial<QueueItem>): QueueItem => {
    const item = queued({ stage: "download", lastError: TRANSIENT_DOWNLOAD.message, ...overrides });
    delete item.title;
    delete item.epubPath;
    return item;
  };

  it("a 429 at the end of the window → kept as deferred, spool kept, owner told ONCE it will be retried in 2 h (S1, S3, S5)", async () => {
    const item = downloadItem({ attempts: 4, nextAttemptAt: 30 * MIN });
    const { pipeline, notify, notices, queue, deps } = setup(
      { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
      { initial: [item], now: () => 30 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([
      expect.objectContaining({ id: "q-1", deferred: true, nextAttemptAt: 30 * MIN + 2 * HOUR }),
    ]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
    expect(notices).toEqual([messages.deferred(LINK, 2 * HOUR, 24)]);
  });

  it("a failed deferred retry → silent, rescheduled 2 h later (S4, S5)", async () => {
    const item = downloadItem({ attempts: 5, nextAttemptAt: 150 * MIN, deferred: true });
    const { pipeline, notify, notices, queue } = setup(
      { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
      { initial: [item], now: () => 150 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(notices).toEqual([]);
    expect(queue.items()).toEqual([
      expect.objectContaining({ deferred: true, attempts: 6, nextAttemptAt: 150 * MIN + 2 * HOUR }),
    ]);
  });

  it("a deferred item past the 24 h limit → abandoned, spool cleaned, owner told the last error (S4)", async () => {
    const item = downloadItem({ attempts: 15, nextAttemptAt: 22 * HOUR + 30 * MIN, deferred: true });
    const { pipeline, notify, notices, queue, deps } = setup(
      { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
      { initial: [item], now: () => 22 * HOUR + 30 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(notices).toEqual([messages.gaveUpDeferred(LINK, TRANSIENT_DOWNLOAD.message, 24)]);
  });

  it("a deferred item that downloads → delivered and the owner gets the title (S5)", async () => {
    const item = downloadItem({ attempts: 5, nextAttemptAt: 150 * MIN, deferred: true });
    const { pipeline, notify, notices, queue } = setup({}, { initial: [item], now: () => 150 * MIN });
    await pipeline.processDue([item], notify);
    expect(notices).toEqual([messages.delivered("Title")]);
    expect(queue.items()).toEqual([]);
  });

  it("a non-429 failure at the end of the window still gives up as before (S2)", async () => {
    const item = downloadItem({ attempts: 4, nextAttemptAt: 30 * MIN });
    const { pipeline, notify, notices, queue } = setup(
      { download: vi.fn().mockRejectedValue(TIMEOUT_DOWNLOAD) },
      { initial: [item], now: () => 30 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(notices).toEqual([messages.gaveUp(LINK, TIMEOUT_DOWNLOAD.message, 30)]);
  });

  it("a new link during the cooldown → NOT downloaded, enqueued as deferred with the cooldown, owner told when (S6)", async () => {
    const waiting = downloadItem({ attempts: 5, nextAttemptAt: 2 * HOUR, deferred: true });
    const { handle, replies, queue, deps, writes } = setup({}, { initial: [waiting], now: () => 30 * MIN });
    await handle(LINK);
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.spool.prepare).not.toHaveBeenCalled();
    expect(replies).toEqual([messages.deferredNew(90 * MIN, 24)]);
    expect(queue.items()).toEqual([
      waiting,
      {
        id: "req-1",
        url: LINK,
        stage: "download",
        attempts: 0,
        firstQueuedAt: 30 * MIN,
        nextAttemptAt: 2 * HOUR,
        lastError: messages.rateLimitedReason,
        deferred: true,
      },
    ]);
    expect(writes.at(-1)?.items).toHaveLength(2);
  });

  it("if deferring during the cooldown cannot be persisted, the link is tried at once as usual", async () => {
    const { handle, replies, logger, deps } = setup({
      queue: {
        enqueue: vi.fn().mockRejectedValue(new Error("ENOSPC")),
        promoteToUpload: vi.fn(),
        recordFailure: vi.fn(),
        remove: vi.fn(),
        markAwaitingDecision: vi.fn(),
        approveOverwrite: vi.fn(),
        items: vi.fn(() => []),
        cooldownUntil: vi.fn(() => 2 * HOUR),
      },
    });
    await handle(LINK);
    expect(logger.error).toHaveBeenCalledWith("could not defer during the cooldown; trying now", expect.anything());
    expect(deps.download).toHaveBeenCalledOnce();
    expect(replies).toEqual([messages.ack, messages.delivered("Title")]);
  });

  it("a batch of due deferred items stops hitting AO3 once one gets another 429: the rest wait 2 h, silently", async () => {
    const first = downloadItem({ id: "q-1", attempts: 5, nextAttemptAt: 150 * MIN, deferred: true });
    const second = downloadItem({ id: "q-2", attempts: 5, nextAttemptAt: 150 * MIN, deferred: true });
    const { pipeline, notify, notices, queue, deps } = setup(
      { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
      { initial: [first, second], now: () => 150 * MIN },
    );
    await pipeline.processDue([first, second], notify);
    expect(deps.download).toHaveBeenCalledOnce();
    expect(notices).toEqual([]);
    expect(queue.items()).toEqual([
      expect.objectContaining({ id: "q-1", deferred: true, attempts: 6, nextAttemptAt: 150 * MIN + 2 * HOUR }),
      expect.objectContaining({
        id: "q-2",
        deferred: true,
        attempts: 6,
        nextAttemptAt: 150 * MIN + 2 * HOUR,
        lastError: TRANSIENT_DOWNLOAD.message,
      }),
    ]);
  });

  it("a link deferred while a deferred retry is in flight is not downloaded if that retry gets another 429", async () => {
    let now = 150 * MIN;
    const inFlight = downloadItem({ attempts: 5, nextAttemptAt: 150 * MIN, deferred: true });
    let release: () => void = () => {};
    const download = vi.fn(
      () =>
        new Promise<DownloadResult>((_, reject) => {
          release = () => reject(TRANSIENT_DOWNLOAD);
        }),
    );
    const { pipeline, handle, notify, queue } = setup({ download }, { initial: [inFlight], now: () => now });
    const batch = pipeline.processDue([inFlight], notify);
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    await handle(LINK); // AO3 cooling down: deferred to the in-flight item's (past) time
    release();
    await batch;
    now = 151 * MIN;
    const newLink = queue.items().find((i) => i.id === "req-1")!;
    await pipeline.processDue([newLink], notify);
    expect(download).toHaveBeenCalledOnce();
    expect(queue.items().find((i) => i.id === "req-1")).toMatchObject({
      deferred: true,
      nextAttemptAt: 151 * MIN + 2 * HOUR,
    });
  });

  it("after a 429, a deferred item that becomes due LATER is tried again (the 429 is older than its turn)", async () => {
    let now = 150 * MIN;
    const first = downloadItem({ id: "q-1", attempts: 5, nextAttemptAt: 150 * MIN, deferred: true });
    const later = downloadItem({ id: "q-2", attempts: 5, nextAttemptAt: 200 * MIN, deferred: true });
    const { pipeline, notify, deps } = setup(
      { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
      { initial: [first, later], now: () => now },
    );
    await pipeline.processDue([first], notify);
    now = 200 * MIN;
    await pipeline.processDue([later], notify);
    expect(deps.download).toHaveBeenCalledTimes(2);
  });

  it("without deferred items, a new link is downloaded as usual even if others are queued", async () => {
    const waiting = downloadItem({ attempts: 1, nextAttemptAt: 3 * MIN });
    const { handle, replies, deps } = setup({}, { initial: [waiting], now: () => 2 * MIN });
    await handle(LINK);
    expect(deps.download).toHaveBeenCalledOnce();
    expect(replies).toEqual([messages.ack, messages.delivered("Title")]);
  });
});

describe("deferral messages (S5, S6)", () => {
  it("say FanFicFare is having trouble, when it will be retried and for how long", () => {
    expect(messages.deferred("Title", 2 * HOUR, 24)).toBe(
      "FanFicFare is having trouble with AO3 right now (it keeps getting “429 Too Many Requests”), " +
        "so I saved “Title” and will try again in about 2 hours. " +
        "I'll keep trying for up to 24 hours from your first request and tell you how it goes.",
    );
    expect(messages.deferredNew(90 * MIN, 24)).toBe(
      "FanFicFare is having trouble with AO3 right now (it keeps getting “429 Too Many Requests”), " +
        "so I saved your request without downloading it and will try again in about 90 minutes. " +
        "I'll keep trying for up to 24 hours and tell you how it goes.",
    );
    expect(messages.gaveUpDeferred("Title", "HTTP Error 429", 24)).toBe(
      "I gave up on “Title”: AO3 kept rate-limiting FanFicFare for 24 hours. Last error: HTTP Error 429. " +
        "Share the link again to try once more.",
    );
  });

  it("round the wait: minutes up to 90, hours past that, never 0", () => {
    expect(messages.deferredNew(30_000, 24)).toContain("in about 1 minute.");
    expect(messages.deferredNew(45 * MIN, 24)).toContain("in about 45 minutes.");
    expect(messages.deferredNew(119 * MIN, 24)).toContain("in about 2 hours.");
    expect(messages.deferredNew(5 * HOUR, 24)).toContain("in about 5 hours.");
  });
});

describe("createBot — wiring", () => {
  function botWith(overrides: Partial<PipelineDeps>) {
    const ctx = setup(overrides);
    const bot = createBot(botConfig, ctx.pipeline, { botInfo });
    const sent: { chatId: unknown; text: string }[] = [];
    bot.api.config.use((_prev, method, payload) => {
      if (method === "sendMessage" && "text" in payload)
        sent.push({ chatId: "chat_id" in payload ? payload.chat_id : undefined, text: String(payload.text) });
      return Promise.resolve(ok());
    });
    return { bot, sent, ...ctx };
  }

  it("a message from someone else gets no reply and runs nothing", async () => {
    const { bot, sent, deps } = botWith({});
    await bot.handleUpdate(textUpdate(1, 99, LINK));
    expect(sent).toEqual([]);
    expect(deps.download).not.toHaveBeenCalled();
  });

  it("a link from the owner is acknowledged and delivered", async () => {
    const { bot, sent } = botWith({});
    await bot.handleUpdate(textUpdate(1, OWNER, LINK));
    expect(sent.map((s) => s.text)).toEqual([messages.ack, messages.delivered("Title")]);
  });

  it("an unreachable Kindle is reported as enqueued (acceptance 1)", async () => {
    const { bot, sent, queue } = botWith({ upload: vi.fn().mockRejectedValue(UNREACHABLE) });
    await bot.handleUpdate(textUpdate(1, OWNER, LINK));
    expect(sent.at(-1)?.text).toBe(messages.queuedUpload("Title", UNREACHABLE.message));
    expect(queue.items()).toHaveLength(1);
  });

  it("notifyOwner sends to the owner's chat (used by retries and startup notices)", async () => {
    const { bot, sent } = botWith({});
    const { notifyOwner } = await import("../telegram/index.js");
    await notifyOwner(bot, OWNER)("hello");
    expect(sent).toEqual([{ chatId: OWNER, text: "hello" }]);
  });
});

describe("createBot — sequential processing (grammY long polling)", () => {
  it("a second message waits until the first one has finished", async () => {
    const events: string[] = [];
    let releaseFirst: (result: DownloadResult) => void = () => {};
    const firstGate = new Promise<DownloadResult>((resolve) => {
      releaseFirst = resolve;
    });
    const download = vi.fn(async (url: string) => {
      const id = url.split("/").at(-1);
      events.push(`download:start ${id}`);
      const result = id === "111" ? await firstGate : RESULT;
      events.push(`download:end ${id}`);
      return result;
    });
    const upload = vi.fn(async (path: string) => {
      events.push(`upload ${path === RESULT.filePath ? "done" : "first"}`);
    });

    const { pipeline } = setup({ download, upload });
    const bot = createBot(botConfig, pipeline, { botInfo });

    // Both messages arrive in the SAME getUpdates batch, exactly as when you share two links quickly.
    let delivered = false;
    bot.api.config.use(async (_prev, method) => {
      if (method === "getUpdates") {
        if (!delivered) {
          delivered = true;
          return {
            ok: true as const,
            result: [
              textUpdate(1, OWNER, "https://archiveofourown.org/works/111"),
              textUpdate(2, OWNER, "https://archiveofourown.org/works/222"),
            ] as never,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ok: true as const, result: [] as never };
      }
      return ok();
    });

    const polling = bot.start();
    await vi.waitFor(() => expect(events).toContain("download:start 111"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual(["download:start 111"]);

    releaseFirst({ filePath: "/spool/req-1/111-First.epub", title: "First" });
    await vi.waitFor(() => expect(events).toContain("upload done"));
    await bot.stop();
    await polling;

    expect(events).toEqual([
      "download:start 111",
      "download:end 111",
      "upload first",
      "download:start 222",
      "download:end 222",
      "upload done",
    ]);
  });
});

describe("delivery action per follow outcome (feature 5; acceptance 1, 3, 5, 6, 7, 12, 13)", () => {
  const FMETA: FicMeta = {
    workId: "65164981",
    url: LINK,
    title: "Title",
    author: "Someone",
    chapters: 12,
    status: "in-progress",
  };
  type Sent = { text: string; action: unknown };

  function followSetup(
    opts: { outcome?: DeliveryOutcome | Error; meta?: FicMeta; initial?: QueueItem[]; upload?: PipelineDeps["upload"] } = {},
  ) {
    const onDelivered = vi.fn(async (_meta: FicMeta | undefined): Promise<DeliveryOutcome> => {
      if (opts.outcome instanceof Error) throw opts.outcome;
      return opts.outcome ?? { kind: "none" };
    });
    const download = vi.fn(async () => ({ ...RESULT, ...(opts.meta !== undefined && { meta: opts.meta }) }));
    const ctx = setup(
      {
        follows: { onDelivered },
        download: download as unknown as PipelineDeps["download"],
        ...(opts.upload !== undefined && { upload: opts.upload }),
      },
      { initial: opts.initial ?? [] },
    );
    const replies: Sent[] = [];
    const notices: Sent[] = [];
    const reply = async (text: string, action?: unknown) => void replies.push({ text, action });
    const notify = async (text: string, action?: unknown) => void notices.push({ text, action });
    return { ...ctx, onDelivered, download, replies, notices, reply, notify };
  }

  const retryItem = (overrides: Partial<QueueItem> = {}) => queued({ meta: FMETA, ...overrides });

  it("offer → delivered + action follow (criterion 1); onDelivered gets the download's meta", async () => {
    const { pipeline, reply, replies, onDelivered } = followSetup({ outcome: { kind: "offer" }, meta: FMETA });
    await pipeline.handle(LINK, reply);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(FMETA);
    expect(replies).toEqual([
      { text: messages.ack, action: undefined },
      { text: messages.delivered("Title"), action: { action: "follow", workId: "65164981" } },
    ]);
  });

  it("none → delivered with no action (criterion 3)", async () => {
    const { pipeline, reply, replies } = followSetup({ outcome: { kind: "none" }, meta: FMETA });
    await pipeline.handle(LINK, reply);
    expect(replies.at(-1)).toEqual({ text: messages.delivered("Title"), action: undefined });
  });

  it("no meta → onDelivered(undefined), no action (criterion 6)", async () => {
    const { pipeline, reply, replies, onDelivered } = followSetup();
    await pipeline.handle(LINK, reply);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(replies.at(-1)).toEqual({ text: messages.delivered("Title"), action: undefined });
  });

  it("updated → deliveredFollowUpdated + action unfollow (criterion 5)", async () => {
    const { pipeline, reply, replies } = followSetup({ outcome: { kind: "updated", chapters: 14 }, meta: FMETA });
    await pipeline.handle(LINK, reply);
    expect(replies.at(-1)).toEqual({
      text: messages.deliveredFollowUpdated("Title", 14),
      action: { action: "unfollow", workId: "65164981" },
    });
  });

  it("completed → deliveredCompletedUnfollowed, no action (criterion 13)", async () => {
    const { pipeline, reply, replies } = followSetup({ outcome: { kind: "completed" }, meta: FMETA });
    await pipeline.handle(LINK, reply);
    expect(replies.at(-1)).toEqual({ text: messages.deliveredCompletedUnfollowed("Title"), action: undefined });
  });

  it("onDelivered rejecting → plain delivered message without action, error logged", async () => {
    const boom = new Error("disk full");
    const { pipeline, reply, replies, logger } = followSetup({ outcome: boom, meta: FMETA });
    await pipeline.handle(LINK, reply);
    expect(replies.at(-1)).toEqual({ text: messages.delivered("Title"), action: undefined });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: boom }));
  });

  it("a failed upload never calls onDelivered", async () => {
    const { pipeline, reply, onDelivered } = followSetup({ upload: vi.fn().mockRejectedValue(UNREACHABLE), meta: FMETA });
    await pipeline.handle(LINK, reply);
    expect(onDelivered).not.toHaveBeenCalled();
  });

  it("downloads exactly once per delivery, whatever the outcome (criterion 12)", async () => {
    for (const outcome of [{ kind: "offer" }, { kind: "updated", chapters: 14 }] as const) {
      const { pipeline, reply, download } = followSetup({ outcome, meta: FMETA });
      await pipeline.handle(LINK, reply);
      expect(download).toHaveBeenCalledTimes(1);
    }
  });

  it("retry: an upload-stage item with meta → onDelivered(meta), delivered + action follow (criterion 7)", async () => {
    const item = retryItem();
    const { pipeline, notify, notices, onDelivered } = followSetup({ outcome: { kind: "offer" }, initial: [item] });
    await pipeline.processDue([item], notify);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(FMETA);
    expect(notices).toEqual([{ text: messages.delivered("Title"), action: { action: "follow", workId: "65164981" } }]);
  });

  it("retry: a download-stage item uses the meta of the retry's download, which runs once", async () => {
    const { epubPath: _e, title: _t, ...rest } = retryItem();
    const item: QueueItem = { ...rest, stage: "download" };
    const { pipeline, notify, notices, onDelivered, download } = followSetup({
      outcome: { kind: "offer" },
      meta: FMETA,
      initial: [item],
    });
    await pipeline.processDue([item], notify);
    expect(download).toHaveBeenCalledTimes(1);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(FMETA);
    expect(notices.at(-1)?.action).toEqual({ action: "follow", workId: "65164981" });
  });

  it("retry: a deferred item whose download succeeds on a retry delivers with its meta and offers Follow (#7, R2.5)", async () => {
    const { epubPath: _e, title: _t, ...rest } = retryItem();
    const item: QueueItem = { ...rest, stage: "download", deferred: true, attempts: 6, nextAttemptAt: 2 * HOUR };
    const { pipeline, notify, notices, onDelivered, download, queue } = followSetup({
      outcome: { kind: "offer" },
      meta: FMETA,
      initial: [item],
    });
    await pipeline.processDue([item], notify);
    expect(download).toHaveBeenCalledTimes(1);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(FMETA);
    expect(notices).toEqual([{ text: messages.delivered("Title"), action: { action: "follow", workId: "65164981" } }]);
    expect(queue.items()).toEqual([]);
  });

  it("retry: an item without meta (pre-feature queue) → onDelivered(undefined), no action", async () => {
    const item = queued({});
    const { pipeline, notify, notices, onDelivered } = followSetup({ initial: [item] });
    await pipeline.processDue([item], notify);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(notices).toEqual([{ text: messages.delivered("Title"), action: undefined }]);
  });

  it("retry: updated and completed outcomes pick their message too", async () => {
    const item = retryItem();
    const a = followSetup({ outcome: { kind: "updated", chapters: 14 }, initial: [item] });
    await a.pipeline.processDue([item], a.notify);
    expect(a.notices).toEqual([
      { text: messages.deliveredFollowUpdated("Title", 14), action: { action: "unfollow", workId: "65164981" } },
    ]);
    const b = followSetup({ outcome: { kind: "completed" }, initial: [item] });
    await b.pipeline.processDue([item], b.notify);
    expect(b.notices).toEqual([{ text: messages.deliveredCompletedUnfollowed("Title"), action: undefined }]);
  });

  it("retry: onDelivered rejecting → plain delivered notice, error logged", async () => {
    const boom = new Error("disk full");
    const item = retryItem();
    const { pipeline, notify, notices, logger } = followSetup({ outcome: boom, initial: [item] });
    await pipeline.processDue([item], notify);
    expect(notices).toEqual([{ text: messages.delivered("Title"), action: undefined }]);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: boom }));
  });

  it("retry: a failed upload never calls onDelivered", async () => {
    const item = retryItem();
    const { pipeline, notify, onDelivered } = followSetup({ upload: vi.fn().mockRejectedValue(UNREACHABLE), initial: [item] });
    await pipeline.processDue([item], notify);
    expect(onDelivered).not.toHaveBeenCalled();
  });
});

/** A promise settled from outside, to hold a step open and observe ordering. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const REF = { workId: "65164981", url: LINK, fallbackTitle: "Title" };

describe("checkMeta (feature 6, T10: R5.1, R5.3, R5.7, R6.4)", () => {
  it("prepares a spool directory, passes it to fetchMeta with the url, and discards it afterwards", async () => {
    const { pipeline, events, deps } = setup();
    const result = await pipeline.checkMeta(REF);
    expect(result).toEqual({ kind: "meta", meta: CHECK_META });
    expect(events).toEqual(["prepare req-1", `fetchMeta ${LINK} -> ${ITEM_DIR}`, "discard req-1"]);
    expect(deps.fetchMeta).toHaveBeenCalledWith(LINK, ITEM_DIR, {
      timeoutMs: 123_000,
      workId: "65164981",
      fallbackTitle: "Title",
    });
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it.each<MetaResult>([
    { kind: "gone" },
    { kind: "unusable", reason: "login" },
    { kind: "failed", failure: "rate-limited", detail: "429" },
    { kind: "failed", failure: "network", detail: "down" },
  ])("passes %j through unchanged", async (metaResult) => {
    const { pipeline } = setup({ fetchMeta: vi.fn(async () => metaResult) });
    expect(await pipeline.checkMeta(REF)).toEqual(metaResult);
  });

  it("discards the spool and rethrows a DownloadLaunchError", async () => {
    const launch = new DownloadLaunchError("fanficfare", new Error("ENOENT"));
    const { pipeline, events } = setup({ fetchMeta: vi.fn().mockRejectedValue(launch) });
    await expect(pipeline.checkMeta(REF)).rejects.toBe(launch);
    expect(events.at(-1)).toBe("discard req-1");
  });

  it("discards the spool when fetchMeta throws anything else, too", async () => {
    const { pipeline, events } = setup({ fetchMeta: vi.fn().mockRejectedValue(new Error("boom")) });
    await expect(pipeline.checkMeta(REF)).rejects.toThrow("boom");
    expect(events.at(-1)).toBe("discard req-1");
  });

  it.each(["download", "upload"] as const)(
    "a queue item for the url (stage %s) → in-queue, with no fetchMeta call",
    async (stage) => {
      const { pipeline, deps } = setup({}, { initial: [queued({ stage })] });
      expect(await pipeline.checkMeta(REF)).toEqual({ kind: "in-queue" });
      expect(deps.fetchMeta).not.toHaveBeenCalled();
      expect(deps.spool.prepare).not.toHaveBeenCalled();
    },
  );

  it("an item for ANOTHER work does not block the check", async () => {
    const { pipeline, deps } = setup(
      {},
      { initial: [queued({ url: "https://archiveofourown.org/works/1" })] },
    );
    expect((await pipeline.checkMeta(REF)).kind).toBe("meta");
    expect(deps.fetchMeta).toHaveBeenCalledOnce();
  });

  it("a deferred item (cooldown) → cooling-down with its time, with no fetchMeta call", async () => {
    const { pipeline, deps } = setup(
      {},
      {
        initial: [
          queued({
            url: "https://archiveofourown.org/works/1",
            stage: "download",
            deferred: true,
            nextAttemptAt: 2 * HOUR,
          }),
        ],
      },
    );
    expect(await pipeline.checkMeta(REF)).toEqual({ kind: "cooling-down", until: 2 * HOUR });
    expect(deps.fetchMeta).not.toHaveBeenCalled();
  });

  it("runs inside the chain: a manual handle and a checkMeta started together never overlap", async () => {
    const gate = deferred();
    const events: string[] = [];
    const { pipeline, handle } = setup({
      download: vi.fn(async () => {
        events.push("download start");
        await gate.promise;
        events.push("download end");
        return RESULT;
      }),
      fetchMeta: vi.fn(async () => {
        events.push("meta");
        return { kind: "gone" } as const;
      }),
    });
    const manual = handle(LINK);
    await vi.waitFor(() => expect(events).toContain("download start"));
    const check = pipeline.checkMeta(REF);
    await Promise.resolve();
    expect(events).toEqual(["download start"]);
    gate.resolve();
    await Promise.all([manual, check]);
    expect(events).toEqual(["download start", "download end", "meta"]);
  });

  it("no download runs during a meta run", async () => {
    const gate = deferred();
    const events: string[] = [];
    const { pipeline, handle } = setup({
      fetchMeta: vi.fn(async () => {
        events.push("meta start");
        await gate.promise;
        events.push("meta end");
        return { kind: "gone" } as const;
      }),
      download: vi.fn(async () => {
        events.push("download");
        return RESULT;
      }),
    });
    const check = pipeline.checkMeta(REF);
    const manual = handle(LINK);
    await vi.waitFor(() => expect(events).toContain("meta start"));
    await Promise.resolve();
    expect(events).toEqual(["meta start"]);
    gate.resolve();
    await Promise.all([check, manual]);
    expect(events).toEqual(["meta start", "meta end", "download"]);
  });
});

describe("discardQueued (feature 6, T10: R8.3)", () => {
  const other = "https://archiveofourown.org/works/2";

  it("removes only the items with that url, discards each one's spool, and resolves how many", async () => {
    const give = vi.fn();
    const remove = vi.fn();
    const { pipeline, queue, deps } = setup(
      { removeFromKindle: remove, updates: { gaveUp: give, deliveredManually: vi.fn() } },
      {
        initial: [
          queued({ id: "a", stage: "download" }),
          queued({ id: "b", url: other }),
          queued({ id: "c", stage: "upload" }),
        ],
      },
    );
    expect(await pipeline.discardQueued({ workId: "65164981", url: LINK })).toBe(2);
    expect(queue.items().map((i) => i.id)).toEqual(["b"]);
    expect(deps.spool.discard).toHaveBeenCalledTimes(2);
    expect(deps.spool.discard).toHaveBeenCalledWith("a");
    expect(deps.spool.discard).toHaveBeenCalledWith("c");
    expect(remove).not.toHaveBeenCalled();
    expect(give).not.toHaveBeenCalled();
  });

  it("resolves 0 when there is nothing for that url", async () => {
    const { pipeline } = setup({}, { initial: [queued({ url: other })] });
    expect(await pipeline.discardQueued({ workId: "65164981", url: LINK })).toBe(0);
  });

  it("runs inside the chain", async () => {
    const gate = deferred();
    const events: string[] = [];
    let started = false;
    const { pipeline, handle } = setup(
      {
        download: vi.fn(async () => {
          started = true;
          await gate.promise;
          events.push("download end");
          return RESULT;
        }),
        spool: {
          prepare: vi.fn(async (id: string) => `${SPOOL}/${id}`),
          discard: vi.fn(async (id: string) => {
            events.push(`discard ${id}`);
          }),
        },
      },
      { initial: [queued({ id: "z", url: other })] },
    );
    const manual = handle(LINK);
    await vi.waitFor(() => expect(started).toBe(true));
    const discarding = pipeline.discardQueued({ workId: "2", url: other });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([]);
    gate.resolve();
    await Promise.all([manual, discarding]);
    expect(events.indexOf("download end")).toBeLessThan(events.indexOf("discard z"));
  });
});

describe("deliverUpdate (feature 6, T11: R6, R7.2, R10.1, R11.1)", () => {
  const UMETA: FicMeta = {
    workId: "65164981",
    url: LINK,
    title: "Réal Title",
    author: "A",
    chapters: 14,
    status: "in-progress",
    remoteFile: "65164981-R_al_Title.epub",
  };
  const UPDATE = { workId: "65164981", url: LINK, fromChapters: 12, toChapters: 14 };
  type Sent = { text: string; action: unknown };

  function updateSetup(
    opts: {
      meta?: FicMeta;
      outcome?: DeliveryOutcome;
      initial?: QueueItem[];
      overrides?: Partial<PipelineDeps>;
    } = {},
  ) {
    const meta = opts.meta ?? UMETA;
    const onDelivered = vi.fn(async (): Promise<DeliveryOutcome> => opts.outcome ?? { kind: "updated", chapters: meta.chapters });
    const download = vi.fn(async () => ({ ...RESULT, title: "Real_Title", meta }));
    const ctx = setup(
      { follows: { onDelivered }, download: download as unknown as PipelineDeps["download"], ...opts.overrides },
      { initial: opts.initial ?? [] },
    );
    const sent: Sent[] = [];
    const notify = async (text: string, action?: unknown) => void sent.push({ text, action });
    return { ...ctx, onDelivered, download, sent, notify };
  }

  it("happy path: ONE message deliveredNewChapters(meta.title, 2) with the unfollow action, no ack", async () => {
    const { pipeline, notify, sent, onDelivered, events, deps } = updateSetup();
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "delivered" });
    expect(sent).toEqual([
      { text: messages.deliveredNewChapters("Réal Title", 2), action: { action: "unfollow", workId: "65164981" } },
    ]);
    expect(onDelivered).toHaveBeenCalledExactlyOnceWith(UMETA);
    expect(events).toEqual([
      "prepare req-1",
      `upload ${RESULT.filePath}`,
      "discard req-1",
    ]);
    expect(deps.fetchMeta).not.toHaveBeenCalled();
    expect(sent.map((m) => m.text)).not.toContain(messages.ack);
  });

  it("one new chapter → the singular text", async () => {
    const { pipeline, notify, sent } = updateSetup({ meta: { ...UMETA, chapters: 13 } });
    await pipeline.deliverUpdate(UPDATE, notify);
    expect(sent[0]?.text).toBe(messages.deliveredNewChapters("Réal Title", 1));
  });

  it.each([
    ["equal to updateFrom", 12],
    ["below updateFrom (a replacement)", 9],
  ])("N ≤ 0 (%s) → feature 5's deliveredFollowUpdated with unfollow, never '0 new chapters'", async (_n, chapters) => {
    const { pipeline, notify, sent } = updateSetup({ meta: { ...UMETA, chapters } });
    await pipeline.deliverUpdate({ ...UPDATE, toChapters: chapters }, notify);
    expect(sent).toEqual([
      {
        text: messages.deliveredFollowUpdated("Real_Title", chapters),
        action: { action: "unfollow", workId: "65164981" },
      },
    ]);
  });

  it("completed → the single deliveredCompletedUnfollowed, no button; fetchMeta is not called", async () => {
    const { pipeline, notify, sent, deps } = updateSetup({
      meta: { ...UMETA, status: "completed" },
      outcome: { kind: "completed" },
    });
    await pipeline.deliverUpdate(UPDATE, notify);
    expect(sent).toEqual([{ text: messages.deliveredCompletedUnfollowed("Real_Title"), action: undefined }]);
    expect(deps.fetchMeta).not.toHaveBeenCalled();
  });

  it.each(["offer", "none"] as const)("outcome %s → feature 5's text, even with updateFrom", async (kind) => {
    const { pipeline, notify, sent } = updateSetup({ outcome: { kind } });
    await pipeline.deliverUpdate(UPDATE, notify);
    expect(sent[0]?.text).toBe(messages.delivered("Real_Title"));
  });

  it("guards inside the chain: a queue item for the url → in-queue; no prepare, download or message", async () => {
    const { pipeline, notify, sent, download, deps } = updateSetup({ initial: [queued({})] });
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "in-queue" });
    expect(download).not.toHaveBeenCalled();
    expect(deps.spool.prepare).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("guards inside the chain: a cooldown → cooling-down{until}; no download, no message, nothing enqueued", async () => {
    const other = queued({
      id: "q-9",
      url: "https://archiveofourown.org/works/1",
      stage: "download",
      deferred: true,
      nextAttemptAt: 3 * HOUR,
    });
    const { pipeline, notify, sent, download, queue } = updateSetup({ initial: [other] });
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "cooling-down", until: 3 * HOUR });
    expect(download).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(queue.items()).toHaveLength(1);
  });

  it("joins the chain: a deliverUpdate and a manual handle never overlap", async () => {
    const gate = deferred();
    const events: string[] = [];
    let first = true;
    const { pipeline, handle, notify } = updateSetup({
      overrides: {
        download: vi.fn(async () => {
          events.push("download start");
          if (first) {
            first = false;
            await gate.promise;
          }
          events.push("download end");
          return { ...RESULT, meta: UMETA };
        }),
      },
    });
    const manual = handle(LINK);
    await vi.waitFor(() => expect(events).toContain("download start"));
    const update = pipeline.deliverUpdate(UPDATE, notify);
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["download start"]);
    gate.resolve();
    await Promise.all([manual, update]);
    expect(events).toEqual(["download start", "download end", "download start", "download end"]);
  });

  it("Kindle failure → enqueued at stage upload with updateFrom/updateTo/replaces, feature 2's queuedUpload, queued{ao3Unreachable:false}", async () => {
    const { pipeline, notify, sent, queue } = updateSetup({
      overrides: { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
    });
    const result = await pipeline.deliverUpdate({ ...UPDATE, replaces: "old.epub" }, notify);
    expect(result).toEqual({ kind: "queued", ao3Unreachable: false });
    expect(queue.items()).toEqual([
      expect.objectContaining({
        id: "req-1",
        stage: "upload",
        updateFrom: 12,
        updateTo: 14,
        replaces: "old.epub",
        meta: UMETA,
      }),
    ]);
    expect(sent).toEqual([
      { text: messages.queuedUpload("Real_Title", UNREACHABLE.message), action: undefined },
    ]);
  });

  it("an enqueue without replaces stores none", async () => {
    const { pipeline, notify, queue } = updateSetup({
      overrides: { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
    });
    await pipeline.deliverUpdate(UPDATE, notify);
    expect(queue.items()[0]).not.toHaveProperty("replaces");
  });

  it.each([
    ["429", TRANSIENT_DOWNLOAD],
    ["a timeout", TIMEOUT_DOWNLOAD],
    [
      "a network error",
      new DownloadFailedError(
        "exit-code",
        "fanficfare exited with code 1: Connection reset",
        "requests.exceptions.ConnectionError: Max retries exceeded",
      ),
    ],
  ])("download failing with %s → enqueued at stage download, queued{ao3Unreachable:true}", async (_name, error) => {
    const { pipeline, notify, sent, queue } = updateSetup({
      overrides: { download: vi.fn().mockRejectedValue(error) },
    });
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "queued", ao3Unreachable: true });
    expect(queue.items()).toEqual([
      expect.objectContaining({ stage: "download", updateFrom: 12, updateTo: 14 }),
    ]);
    expect(sent).toEqual([{ text: messages.queuedDownload(error.message, 30), action: undefined }]);
  });

  it("download failing with HTTP 5xx → enqueued with the usual message, queued{ao3Unreachable:false}", async () => {
    const { pipeline, notify, sent, queue } = updateSetup({
      overrides: { download: vi.fn().mockRejectedValue(UNAVAILABLE_DOWNLOAD) },
    });
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "queued", ao3Unreachable: false });
    expect(queue.items()).toHaveLength(1);
    expect(sent[0]?.text).toBe(messages.queuedDownload(UNAVAILABLE_DOWNLOAD.message, 30));
  });

  it("download failing with HTTP 403 → enqueued like a manual link, queued{ao3Unreachable:false}", async () => {
    const forbidden = new DownloadFailedError(
      "exit-code",
      "fanficfare exited with code 1: HTTP Error 403: Forbidden",
      "HTTPErrorFFF: HTTP Error in FFF 'Forbidden'(403)",
    );
    const { pipeline, notify, queue } = updateSetup({
      overrides: { download: vi.fn().mockRejectedValue(forbidden) },
    });
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "queued", ao3Unreachable: false });
    expect(queue.items()).toEqual([expect.objectContaining({ stage: "download", updateFrom: 12 })]);
  });

  it.each([
    ["DownloadLaunchError", new DownloadLaunchError("fanficfare", new Error("ENOENT")), undefined],
    ["an empty EPUB / unexpected error", new Error("empty epub"), undefined],
    ["UploadConfigError", BROKEN_KEY, "upload"],
  ])(
    "permanent failure on the first attempt (%s) → exactly ONE failureMessage, same as handle; nothing enqueued; spool cleaned; failed",
    async (_name, error, stage) => {
      const overrides: Partial<PipelineDeps> =
        stage === "upload"
          ? { upload: vi.fn().mockRejectedValue(error) }
          : { download: vi.fn().mockRejectedValue(error) };
      const update = updateSetup({ overrides });
      const result = await update.pipeline.deliverUpdate(UPDATE, update.notify);
      const manual = setup(overrides);
      await manual.handle(LINK);
      const manualText = manual.replies.at(-1);
      expect(result.kind).toBe("failed");
      expect(update.sent).toEqual([{ text: manualText, action: undefined }]);
      expect(update.queue.items()).toEqual([]);
      expect(update.events.at(-1)).toBe("discard req-1");
      expect(update.logger.error).toHaveBeenCalled();
    },
  );

  it("a later delivery from retry() of such an item sends the new-chapters text", async () => {
    const item = queued({ meta: UMETA, updateFrom: 12, updateTo: 14, title: "Real_Title" });
    const { pipeline, notify, sent } = updateSetup({ initial: [item] });
    await pipeline.processDue([item], notify);
    expect(sent).toEqual([
      { text: messages.deliveredNewChapters("Réal Title", 2), action: { action: "unfollow", workId: "65164981" } },
    ]);
  });

  it("a retry of an item WITHOUT updateFrom still sends feature 5's text (criterion 19)", async () => {
    const item = queued({ meta: UMETA, title: "Real_Title" });
    const { pipeline, notify, sent } = updateSetup({ initial: [item] });
    await pipeline.processDue([item], notify);
    expect(sent).toEqual([
      {
        text: messages.deliveredFollowUpdated("Real_Title", 14),
        action: { action: "unfollow", workId: "65164981" },
      },
    ]);
  });
});

describe("update hooks and the replaced file (feature 6, T12: R5.8, R6.8, R6.10)", () => {
  const UMETA: FicMeta = {
    workId: "65164981",
    url: LINK,
    title: "Title",
    author: "A",
    chapters: 14,
    status: "in-progress",
  };
  const UPDATE = { workId: "65164981", url: LINK, fromChapters: 12, toChapters: 14 };
  const UPLOAD_OPTIONS = {
    sshKeyPath: "/keys/kindle",
    kindleUser: "root",
    kindleHost: "192.168.1.50",
    port: 2222,
    remotePath: "/mnt/us/documents/books/AO3/",
    connectTimeoutSec: 7,
    timeoutMs: 45_000,
  };

  function hookSetup(overrides: Partial<PipelineDeps> = {}, opts: { initial?: QueueItem[]; now?: () => number } = {}) {
    const gaveUp = vi.fn();
    const deliveredManually = vi.fn();
    const ctx = setup(
      {
        download: vi.fn(async () => ({ ...RESULT, meta: UMETA })) as unknown as PipelineDeps["download"],
        follows: { onDelivered: async () => ({ kind: "updated", chapters: 14 }) },
        updates: { gaveUp, deliveredManually },
        ...overrides,
      },
      opts,
    );
    return { ...ctx, gaveUp, deliveredManually };
  }

  describe("gaveUp (R6.8)", () => {
    const upd = (o: Partial<QueueItem> = {}) => queued({ updateFrom: 12, updateTo: 14, meta: UMETA, ...o });

    it("a retry that gives up (window ran out) calls gaveUp({workId, chapters: updateTo}) AFTER feature 2's message", async () => {
      const item = upd({ stage: "download", attempts: 4, nextAttemptAt: 30 * MIN });
      delete item.epubPath;
      const { pipeline, notify, events, gaveUp, queue } = hookSetup(
        { download: vi.fn().mockRejectedValue(TIMEOUT_DOWNLOAD) },
        { initial: [item], now: () => 30 * MIN },
      );
      gaveUp.mockImplementation(() => events.push("hook gaveUp"));
      await pipeline.processDue([item], notify);
      expect(queue.items()).toEqual([]);
      expect(gaveUp).toHaveBeenCalledExactlyOnceWith({ workId: "65164981", chapters: 14 });
      expect(events.at(-2)).toBe(`notify ${messages.gaveUp("Title", TIMEOUT_DOWNLOAD.message, 30)}`);
      expect(events.at(-1)).toBe("hook gaveUp");
    });

    it("a deferred item that gives up at the 24 h limit calls gaveUp", async () => {
      const item = upd({
        stage: "download",
        attempts: 15,
        nextAttemptAt: 22 * HOUR + 30 * MIN,
        deferred: true,
      });
      delete item.epubPath;
      const { pipeline, notify, notices, gaveUp } = hookSetup(
        { download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) },
        { initial: [item], now: () => 22 * HOUR + 30 * MIN },
      );
      await pipeline.processDue([item], notify);
      expect(notices).toEqual([messages.gaveUpDeferred("Title", TRANSIENT_DOWNLOAD.message, 24)]);
      expect(gaveUp).toHaveBeenCalledExactlyOnceWith({ workId: "65164981", chapters: 14 });
    });

    it("a retry removed for a permanent failure calls gaveUp", async () => {
      const item = upd();
      const { pipeline, notify, notices, gaveUp, queue } = hookSetup(
        { upload: vi.fn().mockRejectedValue(BROKEN_KEY) },
        { initial: [item], now: () => 1 * MIN },
      );
      await pipeline.processDue([item], notify);
      expect(queue.items()).toEqual([]);
      expect(notices).toEqual([messages.uploadConfig(BROKEN_KEY.message)]);
      expect(gaveUp).toHaveBeenCalledExactlyOnceWith({ workId: "65164981", chapters: 14 });
    });

    it("an item WITHOUT updateTo (a manual link) calls nothing when it gives up or fails permanently", async () => {
      const giveUpItem = queued({ stage: "download", attempts: 4, nextAttemptAt: 30 * MIN });
      delete giveUpItem.epubPath;
      const a = hookSetup({ download: vi.fn().mockRejectedValue(TIMEOUT_DOWNLOAD) }, { initial: [giveUpItem], now: () => 30 * MIN });
      await a.pipeline.processDue([giveUpItem], a.notify);
      expect(a.queue.items()).toEqual([]);
      const permanentItem = queued({});
      const b = hookSetup({ upload: vi.fn().mockRejectedValue(BROKEN_KEY) }, { initial: [permanentItem], now: () => 1 * MIN });
      await b.pipeline.processDue([permanentItem], b.notify);
      expect(a.gaveUp).not.toHaveBeenCalled();
      expect(b.gaveUp).not.toHaveBeenCalled();
    });

    it("an intermediate failed retry calls nothing", async () => {
      const item = upd();
      const { pipeline, notify, gaveUp, queue } = hookSetup(
        { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
        { initial: [item], now: () => 1 * MIN },
      );
      await pipeline.processDue([item], notify);
      expect(queue.items()).toHaveLength(1);
      expect(gaveUp).not.toHaveBeenCalled();
    });

    it("the first-attempt permanent failure calls gaveUp with toChapters (R6.10)", async () => {
      const { pipeline, notify, gaveUp } = hookSetup({
        download: vi.fn().mockRejectedValue(new DownloadLaunchError("fanficfare", new Error("ENOENT"))),
      });
      const result = await pipeline.deliverUpdate(UPDATE, notify);
      expect(result.kind).toBe("failed");
      expect(gaveUp).toHaveBeenCalledExactlyOnceWith({ workId: "65164981", chapters: 14 });
    });

    it("a transient first-attempt failure (enqueued) does not call gaveUp", async () => {
      const { pipeline, notify, gaveUp } = hookSetup({ upload: vi.fn().mockRejectedValue(UNREACHABLE) });
      await pipeline.deliverUpdate(UPDATE, notify);
      expect(gaveUp).not.toHaveBeenCalled();
    });

    it("an update waiting for the Kindle does not give up and does not call gaveUp (kindle-wait-queue S1)", async () => {
      const item = upd({ attempts: 4, nextAttemptAt: 30 * MIN });
      const { pipeline, notify, notices, gaveUp, queue } = hookSetup(
        { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
        { initial: [item], now: () => 30 * MIN },
      );
      await pipeline.processDue([item], notify);
      expect(queue.items()).toEqual([expect.objectContaining({ id: "q-1", waitingForKindle: true })]);
      expect(gaveUp).not.toHaveBeenCalled();
      expect(notices).toEqual([messages.waitingForKindle("Title", 30 * MIN)]);
    });

    it("a throwing gaveUp hook is logged and changes neither the queue nor the messages", async () => {
      const item = upd({ stage: "download", attempts: 4, nextAttemptAt: 30 * MIN });
      delete item.epubPath;
      const { pipeline, notify, notices, gaveUp, queue, logger } = hookSetup(
        { download: vi.fn().mockRejectedValue(TIMEOUT_DOWNLOAD) },
        { initial: [item], now: () => 30 * MIN },
      );
      gaveUp.mockImplementation(() => {
        throw new Error("hook broke");
      });
      await expect(pipeline.processDue([item], notify)).resolves.toBeUndefined();
      expect(queue.items()).toEqual([]);
      expect(notices).toEqual([messages.gaveUp("Title", TIMEOUT_DOWNLOAD.message, 30)]);
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ workId: "65164981" }));
    });
  });

  describe("deliveredManually (R6.8)", () => {
    it("a successful handle calls deliveredManually(workId)", async () => {
      const { handle, deliveredManually } = hookSetup();
      await handle(LINK);
      expect(deliveredManually).toHaveBeenCalledExactlyOnceWith("65164981");
    });

    it("a successful retry of an item without updateFrom calls it", async () => {
      const item = queued({ meta: UMETA });
      const { pipeline, notify, deliveredManually } = hookSetup({}, { initial: [item], now: () => 1 * MIN });
      await pipeline.processDue([item], notify);
      expect(deliveredManually).toHaveBeenCalledExactlyOnceWith("65164981");
    });

    it("a manual link that fails calls nothing", async () => {
      const { handle, deliveredManually } = hookSetup({ upload: vi.fn().mockRejectedValue(UNREACHABLE) });
      await handle(LINK);
      expect(deliveredManually).not.toHaveBeenCalled();
    });

    it("a delivery started by the check (deliverUpdate, and its retry) does not call it", async () => {
      const a = hookSetup();
      await a.pipeline.deliverUpdate(UPDATE, a.notify);
      const item = queued({ meta: UMETA, updateFrom: 12, updateTo: 14 });
      const b = hookSetup({}, { initial: [item], now: () => 1 * MIN });
      await b.pipeline.processDue([item], b.notify);
      expect(b.queue.items()).toEqual([]);
      expect(a.deliveredManually).not.toHaveBeenCalled();
      expect(b.deliveredManually).not.toHaveBeenCalled();
    });

    it("a throwing hook is logged and the delivery stands", async () => {
      const { handle, deliveredManually, replies, logger, events } = hookSetup();
      deliveredManually.mockImplementation(() => {
        throw new Error("hook broke");
      });
      await expect(handle(LINK)).resolves.toBeUndefined();
      expect(replies.at(-1)).toBe(messages.deliveredFollowUpdated("Title", 14));
      expect(events.at(-1)).toBe("discard req-1");
      expect(logger.error).toHaveBeenCalled();
    });

    it("works without any hooks configured (existing deps)", async () => {
      const { handle, replies } = setup();
      await handle(LINK);
      expect(replies.at(-1)).toBe(messages.delivered("Title"));
    });
  });

  describe("replacing the previous Kindle file (R5.8)", () => {
    it("after a successful upload removeFromKindle is called once with remotePath + replaces and the upload options; the normal message follows", async () => {
      const { pipeline, deps, events } = hookSetup();
      const sent: string[] = [];
      const say = async (t: string) => void sent.push(t);
      const result = await pipeline.deliverUpdate({ ...UPDATE, fromChapters: 20, replaces: "old name.epub" }, say);
      expect(result).toEqual({ kind: "delivered" });
      expect(deps.removeFromKindle).toHaveBeenCalledExactlyOnceWith(
        "/mnt/us/documents/books/AO3/old name.epub",
        UPLOAD_OPTIONS,
      );
      expect(events.indexOf(`upload ${RESULT.filePath}`)).toBeLessThan(
        events.indexOf("remove /mnt/us/documents/books/AO3/old name.epub"),
      );
      expect(sent).toEqual([messages.deliveredFollowUpdated("Title", 14)]);
    });

    it("adds the slash when remotePath has none", async () => {
      const ctx = hookSetup();
      const pipeline = createPipeline({ ...config, remotePath: "/mnt/us/docs" }, ctx.deps);
      await pipeline.deliverUpdate({ ...UPDATE, replaces: "old.epub" }, ctx.notify);
      expect(ctx.deps.removeFromKindle).toHaveBeenCalledWith(
        "/mnt/us/docs/old.epub",
        expect.objectContaining({ remotePath: "/mnt/us/docs" }),
      );
    });

    it("is not called when replaces is undefined, or equals the new file's base name", async () => {
      const a = hookSetup();
      await a.pipeline.deliverUpdate(UPDATE, a.notify);
      const b = hookSetup();
      await b.pipeline.deliverUpdate({ ...UPDATE, replaces: "65164981-Title.epub" }, b.notify);
      expect(a.deps.removeFromKindle).not.toHaveBeenCalled();
      expect(b.deps.removeFromKindle).not.toHaveBeenCalled();
    });

    it("a handle (every ordinary request) never calls it", async () => {
      const { handle, deps } = hookSetup();
      await handle(LINK);
      expect(deps.removeFromKindle).not.toHaveBeenCalled();
    });

    it.each(["", ".", "..", "../x", "a/b", "a\0b"])("an unsafe name %j is refused with a warning, no call", async (name) => {
      const { pipeline, notify, deps, logger } = hookSetup();
      const result = await pipeline.deliverUpdate({ ...UPDATE, replaces: name }, notify);
      expect(result).toEqual({ kind: "delivered" });
      expect(deps.removeFromKindle).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ workId: "65164981" }),
      );
    });

    it("a failing removeFromKindle logs a warning and the delivery stands", async () => {
      const onDelivered = vi.fn(async (): Promise<DeliveryOutcome> => ({ kind: "updated", chapters: 14 }));
      const { pipeline, deps, logger, queue } = hookSetup({
        follows: { onDelivered },
        removeFromKindle: vi.fn().mockRejectedValue(UNREACHABLE),
      });
      const sent: string[] = [];
      const result = await pipeline.deliverUpdate(
        { ...UPDATE, fromChapters: 20, replaces: "old.epub" },
        async (t) => void sent.push(t),
      );
      expect(result).toEqual({ kind: "delivered" });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ workId: "65164981", file: "old.epub" }),
      );
      expect(onDelivered).toHaveBeenCalledOnce();
      expect(sent).toEqual([messages.deliveredFollowUpdated("Title", 14)]);
      expect(queue.items()).toEqual([]);
      expect(deps.spool.discard).toHaveBeenCalledWith("req-1");
    });

    it("a failing delete during a retry still removes the queue item, cleans the spool and notifies", async () => {
      const item = queued({ meta: UMETA, updateFrom: 12, updateTo: 14, replaces: "old.epub" });
      const { pipeline, notify, notices, queue, deps, logger } = hookSetup(
        { removeFromKindle: vi.fn().mockRejectedValue(UNREACHABLE) },
        { initial: [item], now: () => 1 * MIN },
      );
      await pipeline.processDue([item], notify);
      expect(queue.items()).toEqual([]);
      expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
      expect(notices).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalled();
    });

    it("an upload failure enqueues with replaces and does NOT delete; the retry's upload then deletes once", async () => {
      const upload = vi
        .fn<PipelineDeps["upload"]>()
        .mockRejectedValueOnce(UNREACHABLE)
        .mockResolvedValue(undefined);
      const { pipeline, notify, deps, queue } = hookSetup({ upload });
      const first = await pipeline.deliverUpdate({ ...UPDATE, replaces: "old.epub" }, notify);
      expect(first).toEqual({ kind: "queued", ao3Unreachable: false });
      expect(queue.items()[0]?.replaces).toBe("old.epub");
      expect(deps.removeFromKindle).not.toHaveBeenCalled();
      await pipeline.processDue(queue.items(), notify);
      expect(queue.items()).toEqual([]);
      expect(deps.removeFromKindle).toHaveBeenCalledExactlyOnceWith(
        "/mnt/us/documents/books/AO3/old.epub",
        UPLOAD_OPTIONS,
      );
    });
  });
});

describe("queued documents (kindle-wait-queue S4–S6)", () => {
  const FOLDER = "/mnt/us/documents/pdfs/";
  const docItem = (overrides: Partial<QueueItem> = {}): QueueItem =>
    queued({
      id: "d-1",
      url: "document:Libro.pdf",
      epubPath: `${SPOOL}/d-1/Libro.pdf`,
      title: "Libro.pdf",
      kind: "document",
      remoteFolder: FOLDER,
      fileName: "Libro.pdf",
      ...overrides,
    });

  it("queueDocument prepares the spool dir, fetches the file into it and enqueues an upload-stage document item", async () => {
    const { pipeline, events, queue } = setup();
    const fetch = vi.fn(async (dest: string) => {
      events.push(`fetch ${dest}`);
    });
    await pipeline.queueDocument({ fileName: "Libro.pdf", folder: FOLDER, detail: "Host is down", fetch });
    expect(events).toEqual(["prepare req-1", `fetch ${SPOOL}/req-1/Libro.pdf`]);
    expect(queue.items()).toEqual([
      expect.objectContaining({
        id: "req-1",
        stage: "upload",
        epubPath: `${SPOOL}/req-1/Libro.pdf`,
        title: "Libro.pdf",
        kind: "document",
        remoteFolder: FOLDER,
        fileName: "Libro.pdf",
        lastError: "Host is down",
      }),
    ]);
  });

  it("queueDocument cleans the spool and rejects when the fetch fails; nothing is queued", async () => {
    const { pipeline, deps, queue } = setup();
    await expect(
      pipeline.queueDocument({
        fileName: "Libro.pdf",
        folder: FOLDER,
        detail: "x",
        fetch: async () => {
          throw new Error("telegram down");
        },
      }),
    ).rejects.toThrow("telegram down");
    expect(deps.spool.discard).toHaveBeenCalledWith("req-1");
    expect(queue.items()).toEqual([]);
  });

  it("retry with no same-name file → uploads to the document's folder, announces, removes, cleans the spool", async () => {
    const item = docItem();
    const exists = vi.fn(async () => false);
    const { pipeline, notify, notices, queue, deps, events } = setup({ exists }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(exists).toHaveBeenCalledWith(`${FOLDER}Libro.pdf`, expect.objectContaining({ kindleHost: "192.168.1.50", port: 2222 }));
    expect(deps.upload).toHaveBeenCalledWith(
      `${SPOOL}/d-1/Libro.pdf`,
      expect.objectContaining({ remotePath: FOLDER }),
    );
    expect(events.indexOf("upload /spool/d-1/Libro.pdf")).toBeGreaterThanOrEqual(0);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("d-1");
    expect(notices).toEqual(["Delivered “Libro.pdf” to your Kindle."]);
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.removeFromKindle).not.toHaveBeenCalled();
  });

  it("retry with a same-name file on the Kindle → NO overwrite, item stays queued (paused), spool kept; the question is asserted in the S5 tests", async () => {
    const item = docItem();
    const exists = vi.fn(async () => true);
    const { pipeline, notify, queue, deps } = setup({ exists }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(deps.upload).not.toHaveBeenCalled();
    expect(queue.items()).toEqual([expect.objectContaining({ id: "d-1", kind: "document" })]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
  });

  it("retry: Kindle unreachable at the existence check → stays queued; at the end of the ladder the owner is told once", async () => {
    const item = docItem({ attempts: 4 });
    const exists = vi.fn().mockRejectedValue(UNREACHABLE);
    const { pipeline, notify, notices, queue, deps } = setup({ exists }, { initial: [item], now: () => 30 * MIN });
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([expect.objectContaining({ id: "d-1", waitingForKindle: true, nextAttemptAt: 60 * MIN })]);
    expect(notices).toEqual([messages.waitingForKindle("Libro.pdf", 30 * MIN)]);
    expect(deps.spool.discard).not.toHaveBeenCalled();
    // a second failure is silent
    const waiting = queue.items()[0] as QueueItem;
    await pipeline.processDue([waiting], notify);
    expect(notices).toHaveLength(1);
  });

  it("retry: scp unreachable → stays queued, never given up", async () => {
    const item = docItem({ attempts: 20, waitingForKindle: true });
    const { pipeline, notify, notices, queue } = setup(
      { exists: async () => false, upload: vi.fn().mockRejectedValue(UNREACHABLE) },
      { initial: [item], now: () => 10 * 24 * 60 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toHaveLength(1);
    expect(notices).toEqual([]);
  });

  it("retry: a permanent error (broken key) removes the item and cleans the spool", async () => {
    const item = docItem();
    const { pipeline, notify, queue, deps } = setup(
      { exists: vi.fn().mockRejectedValue(BROKEN_KEY) },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("d-1");
  });

  it("a document item without folder or name is removed, not uploaded as a fic", async () => {
    const item = docItem();
    delete item.remoteFolder;
    const { pipeline, notify, queue, deps } = setup({ exists: async () => false }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(deps.upload).not.toHaveBeenCalled();
    expect(queue.items()).toEqual([]);
  });

  it("a delivered document triggers no follow, no deliveredManually and no daily-check hook", async () => {
    const item = docItem();
    const onDelivered = vi.fn(async () => ({ kind: "none" as const }));
    const deliveredManually = vi.fn();
    const { pipeline, notify } = setup(
      { exists: async () => false, follows: { onDelivered }, updates: { gaveUp: vi.fn(), deliveredManually } },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(deliveredManually).not.toHaveBeenCalled();
  });
});

describe("queued document already on the Kindle: ask Replace / Keep (kindle-wait-queue S5)", () => {
  const FOLDER = "/mnt/us/documents/pdfs/";
  const MB = 1024 * 1024;
  const docItem = (overrides: Partial<QueueItem> = {}): QueueItem =>
    queued({
      id: "d-1",
      url: "document:Libro.pdf",
      epubPath: `${SPOOL}/d-1/Libro.pdf`,
      title: "Libro.pdf",
      kind: "document",
      remoteFolder: FOLDER,
      fileName: "Libro.pdf",
      firstQueuedAt: new Date(2026, 11, 15, 12).getTime(),
      ...overrides,
    });
  const KINDLE_DAY = new Date(2026, 11, 10, 12).getTime();

  /** `notify` that also records the action (the button) each message carries. */
  function recorder() {
    const sent: { text: string; action: unknown }[] = [];
    const send = async (text: string, action?: unknown) => {
      sent.push({ text, action });
    };
    return { sent, send };
  }

  /** Fake file reads: path → info; the Kindle copy is "fetched" into a temp path and inspected there. */
  function fakes(info: { queued?: object; kindle?: object | "unreadable"; fetchFails?: boolean }) {
    const fetchFromKindle = vi.fn(async (_remote: string, local: string) => {
      if (info.fetchFails === true || info.kindle === "unreadable") throw UNREACHABLE;
      return { modifiedAt: KINDLE_DAY, _local: local };
    });
    const inspect = vi.fn(async (path: string) => {
      if (path.startsWith(SPOOL)) {
        if (info.queued === undefined) throw new Error("ENOENT");
        return info.queued;
      }
      return info.kindle;
    });
    return { fetchFromKindle, inspect } as unknown as Pick<PipelineDeps, "fetchFromKindle" | "inspect">;
  }

  it("asks once, with the overwrite buttons bound to the queue item, and pauses the item (no upload, spool kept)", async () => {
    const item = docItem();
    const exists = vi.fn(async () => true);
    const { pipeline, queue, deps } = setup(
      { exists, ...fakes({ queued: { sizeBytes: 1.2 * MB, modifiedAt: 0 }, kindle: { sizeBytes: 1.1 * MB, modifiedAt: KINDLE_DAY } }) },
      { initial: [item], now: () => 1 * MIN },
    );
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    expect(sent).toEqual([
      {
        text: "“Libro.pdf” is already on your Kindle. Queued copy: 1.2 MB, received 15 Dec. On the Kindle: 1.1 MB, 10 Dec. Replace it?",
        action: { action: "overwrite", itemId: "d-1" },
      },
    ]);
    expect(queue.items()).toEqual([expect.objectContaining({ id: "d-1", awaitingDecision: true })]);
    expect(deps.upload).not.toHaveBeenCalled();
    expect(deps.spool.discard).not.toHaveBeenCalled();
  });

  it("two AO3 FanFicFare EPUBs → the question states the chapter counts, queued vs on the Kindle", async () => {
    const item = docItem({ url: "document:Fic.epub", title: "Fic.epub", fileName: "Fic.epub", epubPath: `${SPOOL}/d-1/Fic.epub` });
    const { pipeline } = setup(
      {
        exists: async () => true,
        ...fakes({
          queued: { sizeBytes: 9, modifiedAt: 0, ao3Chapters: 14 },
          kindle: { sizeBytes: 8, modifiedAt: KINDLE_DAY, ao3Chapters: 12 },
        }),
      },
      { initial: [item], now: () => 1 * MIN },
    );
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    expect(sent[0]?.text).toBe(
      "“Fic.epub” is already on your Kindle. Queued copy: 14 chapters. On the Kindle: 12 chapters. Replace it?",
    );
  });

  it("only one side is an AO3 EPUB → size and date instead of chapters", async () => {
    const item = docItem({ fileName: "Fic.epub", title: "Fic.epub", epubPath: `${SPOOL}/d-1/Fic.epub` });
    const { pipeline } = setup(
      {
        exists: async () => true,
        ...fakes({
          queued: { sizeBytes: 2 * MB, modifiedAt: 0, ao3Chapters: 14 },
          kindle: { sizeBytes: 1 * MB, modifiedAt: KINDLE_DAY },
        }),
      },
      { initial: [item], now: () => 1 * MIN },
    );
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    expect(sent[0]?.text).toBe(
      "“Fic.epub” is already on your Kindle. Queued copy: 2 MB, received 15 Dec. On the Kindle: 1 MB, 10 Dec. Replace it?",
    );
  });

  it("the Kindle copy cannot be read → asks without the comparison; the copy is fetched into a temp path outside the spool and the temp is removed", async () => {
    const item = docItem();
    const f = fakes({ queued: { sizeBytes: 5, modifiedAt: 0 }, kindle: "unreadable" });
    const { pipeline } = setup({ exists: async () => true, ...f }, { initial: [item], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    expect(sent).toEqual([{ text: documentMessages.alreadyExists("Libro.pdf"), action: { action: "overwrite", itemId: "d-1" } }]);
    expect(f.fetchFromKindle).toHaveBeenCalledWith(`${FOLDER}Libro.pdf`, expect.not.stringContaining(SPOOL), expect.anything());
  });

  it("the queued file cannot be read either → asks without the comparison", async () => {
    const item = docItem();
    const { pipeline } = setup({ exists: async () => true, ...fakes({ kindle: { sizeBytes: 1, modifiedAt: 1 } }) }, { initial: [item], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    expect(sent[0]?.text).toBe(documentMessages.alreadyExists("Libro.pdf"));
  });

  it("a failing question send is not a pause: the item is retried later and the failure is not a Kindle notice", async () => {
    const item = docItem();
    const { pipeline, queue } = setup({ exists: async () => true, ...fakes({}) }, { initial: [item], now: () => 1 * MIN });
    const send = vi.fn().mockRejectedValue(new Error("telegram down"));
    await pipeline.processDue([item], send);
    const [kept] = queue.items();
    expect(kept).toBeDefined();
    expect(kept).not.toHaveProperty("awaitingDecision");
    expect(kept?.attempts).toBe(1);
  });

  it("a paused item is not retried, not even if handed to processDue again (never asked twice)", async () => {
    const item = docItem();
    const exists = vi.fn(async () => true);
    const { pipeline, queue } = setup({ exists, ...fakes({}) }, { initial: [item], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    const paused = queue.items()[0] as QueueItem;
    await pipeline.processDue([paused], send);
    expect(sent).toHaveLength(1);
    expect(exists).toHaveBeenCalledTimes(1);
  });

  it("after a restart (a fresh pipeline over the persisted item) the old buttons still work: Replace copies over", async () => {
    const paused = docItem({ awaitingDecision: true });
    const exists = vi.fn(async () => true);
    const { pipeline, queue, deps } = setup({ exists }, { initial: [paused], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.answerQueuedDocument("d-1", "replace", send);
    // same serialization chain, no existence check, copied into the document's folder
    expect(exists).not.toHaveBeenCalled();
    expect(deps.upload).toHaveBeenCalledWith(`${SPOOL}/d-1/Libro.pdf`, expect.objectContaining({ remotePath: FOLDER }));
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("d-1");
    expect(sent).toEqual([{ text: "Delivered “Libro.pdf” to your Kindle.", action: undefined }]);
  });

  it("Keep removes the item and its spool file and confirms; nothing is copied", async () => {
    const paused = docItem({ awaitingDecision: true });
    const { pipeline, queue, deps } = setup({}, { initial: [paused], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.answerQueuedDocument("d-1", "keep", send);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("d-1");
    expect(deps.upload).not.toHaveBeenCalled();
    expect(sent).toEqual([{ text: "OK, I kept “Libro.pdf” as it is on your Kindle and dropped the queued copy.", action: undefined }]);
  });

  it("a Keep that fails to drop the item never approves an overwrite (review R3-001)", async () => {
    const paused = docItem({ awaitingDecision: true });
    const { pipeline, queue, deps } = setup({}, { initial: [paused], now: () => 1 * MIN });
    vi.spyOn(queue, "remove").mockRejectedValue(new Error("disk full"));
    const { sent, send } = recorder();
    await pipeline.answerQueuedDocument("d-1", "keep", send);
    expect(queue.items()).toEqual([paused]);
    expect(queue.items()[0]?.overwrite).toBeUndefined();
    expect(deps.upload).not.toHaveBeenCalled();
    expect(sent.map((s) => s.text)).toEqual([documentMessages.unexpected]);
  });

  it("an answer after the item is gone (or twice) → the expired-question reply, nothing touched", async () => {
    const paused = docItem({ awaitingDecision: true });
    const { pipeline, deps } = setup({}, { initial: [paused], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.answerQueuedDocument("d-1", "keep", send);
    await pipeline.answerQueuedDocument("d-1", "replace", send);
    await pipeline.answerQueuedDocument("never-existed", "replace", send);
    expect(sent.slice(1).map((s) => s.text)).toEqual([documentMessages.confirmationExpired, documentMessages.confirmationExpired]);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("an id that is a fic item (not a document) is treated as expired and the fic is untouched", async () => {
    const fic = queued({ id: "f-1" });
    const { pipeline, queue, deps } = setup({}, { initial: [fic], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.answerQueuedDocument("f-1", "keep", send);
    expect(sent.map((s) => s.text)).toEqual([documentMessages.confirmationExpired]);
    expect(queue.items()).toHaveLength(1);
    expect(deps.spool.discard).not.toHaveBeenCalled();
  });

  it("Replace while the Kindle is unreachable: the item stays queued with the approval kept, no question again", async () => {
    const paused = docItem({ awaitingDecision: true });
    const upload = vi.fn().mockRejectedValue(UNREACHABLE);
    const exists = vi.fn(async () => true);
    const { pipeline, queue } = setup({ upload, exists }, { initial: [paused], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.answerQueuedDocument("d-1", "replace", send);
    const [kept] = queue.items();
    expect(kept).toMatchObject({ id: "d-1", overwrite: true, attempts: 1 });
    expect(kept).not.toHaveProperty("awaitingDecision");
    expect(sent).toEqual([]);
    // the next scheduled retry copies over without asking and without an existence check
    upload.mockResolvedValue(undefined);
    await pipeline.processDue([kept as QueueItem], send);
    expect(exists).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(queue.items()).toEqual([]);
    expect(sent.map((s) => s.text)).toEqual(["Delivered “Libro.pdf” to your Kindle."]);
  });

  it("a queued item with an approved overwrite is copied without the existence check", async () => {
    const item = docItem({ overwrite: true });
    const exists = vi.fn(async () => true);
    const { pipeline, deps, queue } = setup({ exists }, { initial: [item], now: () => 1 * MIN });
    const { sent, send } = recorder();
    await pipeline.processDue([item], send);
    expect(exists).not.toHaveBeenCalled();
    expect(deps.upload).toHaveBeenCalledTimes(1);
    expect(queue.items()).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("queueDocument stores an approved overwrite on the item", async () => {
    const { pipeline, queue } = setup();
    await pipeline.queueDocument({ fileName: "Libro.pdf", folder: FOLDER, detail: "Host is down", overwrite: true, fetch: async () => {} });
    expect(queue.items()[0]).toMatchObject({ kind: "document", overwrite: true });
  });

  it("queueDocument without it leaves the field out (an ordinary queued document still asks)", async () => {
    const { pipeline, queue } = setup();
    await pipeline.queueDocument({ fileName: "Libro.pdf", folder: FOLDER, detail: "x", fetch: async () => {} });
    expect(queue.items()[0]).not.toHaveProperty("overwrite");
  });

  it("an answer waits for the work in the chain: no copy overlaps another", async () => {
    const paused = docItem({ awaitingDecision: true });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const upload = vi.fn(async (path: string) => {
      order.push(`start ${path}`);
      await gate;
      order.push(`end ${path}`);
    });
    const other = queued({ id: "q-2", epubPath: `${SPOOL}/q-2/x.epub` });
    const { pipeline } = setup({ upload }, { initial: [paused, other], now: () => 1 * MIN });
    const { send } = recorder();
    const a = pipeline.processDue([other], send);
    const b = pipeline.answerQueuedDocument("d-1", "replace", send);
    await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([a, b]);
    expect(order).toEqual([`start ${SPOOL}/q-2/x.epub`, `end ${SPOOL}/q-2/x.epub`, `start ${SPOOL}/d-1/Libro.pdf`, `end ${SPOOL}/d-1/Libro.pdf`]);
  });
});

describe("a followed fic that grows while its older copy waits in the queue (kindle-wait-queue S7)", () => {
  const NEWMETA: FicMeta = {
    workId: "65164981",
    url: LINK,
    title: "Title",
    author: "A",
    chapters: 14,
    status: "in-progress",
  };
  const oldItem = (overrides: Partial<QueueItem> = {}): QueueItem =>
    queued({ id: "q-1", meta: { ...NEWMETA, chapters: 12 }, ...overrides });
  const UPDATE = { workId: "65164981", url: LINK, fromChapters: 10, toChapters: 14 };

  function replaceSetup(initial: QueueItem[], overrides: Partial<PipelineDeps> = {}, now?: () => number) {
    const sent: { text: string; action: unknown }[] = [];
    const ctx = setup(
      {
        download: vi.fn(async () => ({ ...RESULT, meta: NEWMETA })) as unknown as PipelineDeps["download"],
        follows: { onDelivered: async () => ({ kind: "updated", chapters: 14 }) },
        ...overrides,
      },
      { initial, ...(now !== undefined && { now }) },
    );
    const notify = async (text: string, action?: unknown) => void sent.push({ text, action });
    return { ...ctx, sent, notify };
  }

  it("checkMeta does not skip a queued upload item whose chapter count is known", async () => {
    const { pipeline, deps } = replaceSetup([oldItem()]);
    expect((await pipeline.checkMeta({ workId: "65164981", url: LINK, fallbackTitle: "T" })).kind).toBe("meta");
    expect(deps.fetchMeta).toHaveBeenCalledOnce();
  });

  it("more chapters than the queued manual copy → replaced: old spool deleted, ONE item, updateFrom = the follow's count, no wait notice", async () => {
    const { pipeline, notify, sent, queue, deps } = replaceSetup([oldItem()], {
      upload: vi.fn().mockRejectedValue(UNREACHABLE),
    });
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "queued", ao3Unreachable: false });
    expect(queue.items()).toEqual([
      expect.objectContaining({ id: "req-1", stage: "upload", updateFrom: 10, updateTo: 14, meta: NEWMETA }),
    ]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(sent).toEqual([]);
  });

  it("when the Kindle comes back the owner gets ONE delivery message for everything not yet delivered", async () => {
    const upload = vi.fn().mockRejectedValueOnce(UNREACHABLE).mockResolvedValue(undefined);
    const { pipeline, notify, sent, queue } = replaceSetup([oldItem()], { upload });
    await pipeline.deliverUpdate(UPDATE, notify);
    await pipeline.processDue(queue.items(), notify);
    expect(queue.items()).toEqual([]);
    expect(sent).toEqual([
      { text: messages.deliveredNewChapters("Title", 4), action: { action: "unfollow", workId: "65164981" } },
    ]);
  });

  it("an older queued UPDATE keeps its updateFrom and replaces", async () => {
    const { pipeline, notify, queue } = replaceSetup(
      [oldItem({ updateFrom: 8, updateTo: 12, replaces: "old.epub" })],
      { upload: vi.fn().mockRejectedValue(UNREACHABLE) },
    );
    await pipeline.deliverUpdate({ ...UPDATE, fromChapters: 10 }, notify);
    expect(queue.items()).toEqual([
      expect.objectContaining({ updateFrom: 8, updateTo: 14, replaces: "old.epub" }),
    ]);
  });

  it("the Kindle is up: delivers at once, removes the old item and its spool, deletes the replaced file, one message", async () => {
    const { pipeline, notify, sent, queue, deps } = replaceSetup(
      [oldItem({ updateFrom: 8, updateTo: 12, replaces: "old.epub" })],
    );
    expect(await pipeline.deliverUpdate({ ...UPDATE, fromChapters: 8 }, notify)).toEqual({ kind: "delivered" });
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(deps.removeFromKindle).toHaveBeenCalledWith("/mnt/us/documents/books/AO3/old.epub", expect.anything());
    expect(sent).toHaveLength(1);
  });

  it.each([14, 12, 9])("AO3 has %i chapters, the queued copy 14 or fewer-or-equal → skipped (in-queue)", async (toChapters) => {
    const item = oldItem({ meta: { ...NEWMETA, chapters: Math.max(toChapters, 12) } });
    const { pipeline, notify, sent, deps } = replaceSetup([item]);
    expect(await pipeline.deliverUpdate({ ...UPDATE, toChapters }, notify)).toEqual({ kind: "in-queue" });
    expect(deps.download).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("a queued update compares against updateTo", async () => {
    const { meta: _meta, ...noMeta } = oldItem({ updateFrom: 10, updateTo: 14 });
    const { pipeline, notify, deps } = replaceSetup([noMeta]);
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "in-queue" });
    expect(deps.download).not.toHaveBeenCalled();
  });

  it("a download-stage queued item is skipped as before", async () => {
    const { pipeline, notify, deps, queue } = replaceSetup([queued({ stage: "download" })]);
    expect(await pipeline.deliverUpdate(UPDATE, notify)).toEqual({ kind: "in-queue" });
    expect(deps.download).not.toHaveBeenCalled();
    expect(queue.items()).toHaveLength(1);
  });

  it("an item already waiting for the Kindle: the new one inherits the wait (no second notice) and goes on at the 30-minute cadence", async () => {
    let t = 0;
    const { pipeline, notify, sent, queue } = replaceSetup([oldItem({ waitingForKindle: true, attempts: 7 })], {
      upload: vi.fn().mockRejectedValue(UNREACHABLE),
    }, () => t);
    await pipeline.deliverUpdate(UPDATE, notify);
    expect(queue.items()).toEqual([expect.objectContaining({ id: "req-1", waitingForKindle: true, attempts: 0 })]);
    t = 2 * MIN;
    await pipeline.processDue(queue.items(), notify);
    expect(sent).toEqual([]);
    expect(queue.items()[0]?.nextAttemptAt).toBe(t + 30 * MIN);
  });

  it("the newer download fails (AO3 429): the old item and its spool stay, nothing is enqueued, the check is told to wait", async () => {
    const { pipeline, notify, sent, queue, deps } = replaceSetup([oldItem()], {
      download: vi.fn().mockRejectedValue(TRANSIENT_DOWNLOAD) as unknown as PipelineDeps["download"],
    });
    const result = await pipeline.deliverUpdate(UPDATE, notify);
    expect(result.kind).toBe("cooling-down");
    expect(queue.items().map((i) => i.id)).toEqual(["q-1"]);
    expect(deps.spool.discard).not.toHaveBeenCalledWith("q-1");
    expect(sent).toEqual([]);
  });

  it("a retry of the old item in progress finishes first; the check then re-reads the queue and delivers normally", async () => {
    const gate = deferred();
    const upload = vi.fn(async () => {
      await gate.promise;
    });
    const { pipeline, notify, sent, queue } = replaceSetup([oldItem()], { upload });
    const retrying = pipeline.processDue(queue.items(), notify);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
    const update = pipeline.deliverUpdate(UPDATE, notify);
    await Promise.resolve();
    expect(upload).toHaveBeenCalledOnce();
    gate.resolve();
    await Promise.all([retrying, update]);
    expect(queue.items()).toEqual([]);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(2);
  });
});

describe("a queued item whose saved copy is missing is dropped (kindle-wait-queue T5b, S1)", () => {
  const missing = async () => false;
  const lost = (name: string) => `I lost the saved copy of “${name}”, so I can't send it to your Kindle. Share the link again (or send the file again) to retry.`;
  const docItem = (overrides: Partial<QueueItem> = {}): QueueItem =>
    queued({
      id: "d-1",
      url: "document:Libro.pdf",
      epubPath: `${SPOOL}/d-1/Libro.pdf`,
      title: "Libro.pdf",
      kind: "document",
      remoteFolder: "/mnt/us/documents/pdfs/",
      fileName: "Libro.pdf",
      ...overrides,
    });

  it("message text is exact", () => {
    expect(messages.savedCopyLost("Title")).toBe(lost("Title"));
  });

  it("a check that cannot tell (EACCES, EIO…) never drops the book: the copy is attempted as usual (T5c)", async () => {
    const item = queued({});
    const unsure = async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    const { pipeline, notices, notify, queue, deps } = setup({ savedCopyExists: unsure }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(deps.upload).toHaveBeenCalledWith(item.epubPath, expect.anything());
    expect(queue.items()).toEqual([]);
    expect(notices).toEqual([messages.delivered("Title")]);
  });

  it("the real check: a file → true, a missing path or a path under a file → false, any other stat error → rejects (T5c)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bookcarrier-copy-"));
    try {
      const file = join(dir, "x.epub");
      await writeFile(file, "epub");
      expect(await regularFileExists(file)).toBe(true);
      expect(await regularFileExists(join(dir, "gone.epub"))).toBe(false);
      expect(await regularFileExists(join(file, "child"))).toBe(false);
      expect(await regularFileExists(dir)).toBe(false);
      const eacces = async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      };
      await expect(regularFileExists(file, eacces)).rejects.toThrow("EACCES");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fic retry: removed, spool discarded, told once, no upload", async () => {
    const item = queued({});
    const { pipeline, notices, notify, queue, deps } = setup({ savedCopyExists: missing }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(notices).toEqual([lost("Title")]);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("a waiting (waitingForKindle) fic: same", async () => {
    const item = queued({ attempts: 20, waitingForKindle: true });
    const { pipeline, notices, notify, queue, deps } = setup({ savedCopyExists: missing }, { initial: [item], now: () => 10 * HOUR });
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("q-1");
    expect(notices).toEqual([lost("Title")]);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("queued document retry: same, with the document name; no existence check on the Kindle", async () => {
    const item = docItem();
    const exists = vi.fn(async () => false);
    const { pipeline, notices, notify, queue, deps } = setup({ savedCopyExists: missing, exists }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("d-1");
    expect(notices).toEqual([lost("Libro.pdf")]);
    expect(deps.upload).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  it("Replace answer on a document: same", async () => {
    const item = docItem({ awaitingDecision: true });
    const { pipeline, queue, deps } = setup({ savedCopyExists: missing }, { initial: [item], now: () => 1 * MIN });
    const sent: string[] = [];
    await pipeline.answerQueuedDocument("d-1", "replace", async (t) => void sent.push(t));
    expect(queue.items()).toEqual([]);
    expect(deps.spool.discard).toHaveBeenCalledWith("d-1");
    expect(sent).toEqual([lost("Libro.pdf")]);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("an update item: the gaveUp hook runs", async () => {
    const item = queued({ updateFrom: 2, updateTo: 4 });
    const gaveUp = vi.fn();
    const { pipeline, notify, queue } = setup(
      { savedCopyExists: missing, updates: { gaveUp, deliveredManually: vi.fn() } },
      { initial: [item], now: () => 1 * MIN },
    );
    await pipeline.processDue([item], notify);
    expect(queue.items()).toEqual([]);
    expect(gaveUp).toHaveBeenCalledExactlyOnceWith({ workId: "65164981", chapters: 4 });
  });

  it("file present: unchanged (delivered)", async () => {
    const item = queued({});
    const check = vi.fn(async () => true);
    const { pipeline, notices, notify, queue, deps } = setup({ savedCopyExists: check }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(check).toHaveBeenCalledWith(item.epubPath);
    expect(deps.upload).toHaveBeenCalledWith(item.epubPath, expect.anything());
    expect(queue.items()).toEqual([]);
    expect(notices).toEqual([messages.delivered("Title")]);
  });

  it("a download-stage retry that just downloaded the file is not checked", async () => {
    const item = queued({ stage: "download" });
    delete item.epubPath;
    const check = vi.fn(async () => false);
    const { pipeline, notices, notify } = setup({ savedCopyExists: check }, { initial: [item], now: () => 1 * MIN });
    await pipeline.processDue([item], notify);
    expect(check).not.toHaveBeenCalled();
    expect(notices).toEqual([messages.delivered("Title")]);
  });
});
