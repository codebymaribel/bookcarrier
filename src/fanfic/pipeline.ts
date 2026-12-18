import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Logger, ResolvedConfig } from "../shared/index.js";
import { failureMessage, messages } from "./messages.js";
import type { Queue, QueueItem, Spool } from "../retry-queue/index.js";
import {
  removeFromKindle as defaultRemoveFromKindle,
  UploadFailedError,
  existsOnKindle,
  fetchFromKindle as defaultFetchFromKindle,
  type UploadOptions,
  type uploadToKindle,
} from "../kindle/index.js";
import {
  type CopyComparison,
  inspectFile as defaultInspectFile,
  messages as documentMessages,
} from "../documents/index.js";
import type { Follows } from "../follows/index.js";
import { extractWorkLink } from "./ao3-link.js";
import { DownloadFailedError, type DownloadResult, type downloadEpub } from "./downloader.js";
import { fetchFicMeta as defaultFetchFicMeta, type MetaResult } from "./meta-check.js";
import type { FicMeta } from "./fic-meta.js";
import { ao3FailureOf, classifyFailure, isRateLimited } from "./failure.js";

/** The slice of the config the pipeline needs (the tests do not build a full config). */
export type RequestConfig = Pick<
  ResolvedConfig,
  | "downloadTimeoutMs"
  | "uploadTimeoutMs"
  | "sshConnectTimeoutSec"
  | "kindlePort"
  | "remotePath"
  | "sshKeyPath"
  | "kindleUser"
  | "kindleHost"
  | "giveUpAfterMs"
  | "retryBackoffMinutes"
  | "deferredRetryMs"
  | "deferredGiveUpAfterMs"
>;

/** Everything the pipeline touches outside itself, injectable so tests need no subprocess or disk. */
export type PipelineDeps = {
  download: typeof downloadEpub;
  upload: typeof uploadToKindle;
  spool: Pick<Spool, "prepare" | "discard">;
  queue: Pick<
    Queue,
    "enqueue" | "promoteToUpload" | "recordFailure" | "remove" | "cooldownUntil" | "items" | "markAwaitingDecision" | "approveOverwrite"
  >;
  newId: () => string;
  logger: Logger;
  /** Kindle wait queue: the existence check a queued document makes before copying. Defaults to the real `ssh test -e`. */
  exists?: typeof existsOnKindle;
  /** Kindle wait queue (S5): copies the same-name file on the Kindle back, to compare it. Defaults to the real `ssh … cat`. */
  fetchFromKindle?: typeof defaultFetchFromKindle;
  /** Kindle wait queue (S5): size, date and AO3 chapters of a local file. Defaults to the real reader. */
  inspect?: typeof defaultInspectFile;
  /** Kindle wait queue (T5b): whether a queued item's spool file is still a regular file. Defaults to the real `stat`. */
  savedCopyExists?: (path: string) => Promise<boolean>;
  /** Clock for the cooldown message; defaults to `Date.now`. */
  now?: () => number;
  /** Feature 5: decides, after each delivery, whether to offer Follow (R3.1, R6). */
  follows: Pick<Follows, "onDelivered">;
  /** Feature 6: the metadata-only FanFicFare run of the daily check. Defaults to the real runner. */
  fetchMeta?: typeof defaultFetchFicMeta;
  /** Feature 6, R5.8: deletes the replaced file from the Kindle. Defaults to the real `ssh … rm -f`. */
  removeFromKindle?: typeof defaultRemoveFromKindle;
  /** Feature 6: observers of what the check cares about (R6.8); a hook that throws is logged. */
  updates?: {
    /** The queue removed an item started by the check without delivering it. */
    gaveUp(event: { workId: string; chapters: number }): void;
    /** A fic was delivered by something other than the check (a manual link, or that link's queue retry). */
    deliveredManually(workId: string): void;
  };
};

/**
 * The button a delivery message carries, as the pipeline sees it (no Telegram types here): offer
 * Follow, offer Unfollow, or nothing. `src/telegram/` translates it into an inline keyboard.
 */
export type DeliveryAction =
  | { action: "follow" | "unfollow"; workId: string }
  /** Kindle wait queue (S5): the Replace / Keep buttons of a queued document's question, bound to the queue item. */
  | { action: "overwrite"; itemId: string }
  | undefined;

/** Sends one text to the owner, optionally with a delivery action; failures are the caller's to swallow. */
export type Send = (text: string, action?: DeliveryAction) => Promise<unknown>;

/** A fic as the daily check names it: `url` is canonical, as stored by the follow. */
export type FicRef = { workId: string; url: string };

/** Result of {@link Pipeline.checkMeta}: a meta-only run's outcome, or why none was made. */
export type MetaCheck =
  | MetaResult
  | { kind: "in-queue" }
  | { kind: "cooling-down"; until: number };

/** A daily-check update of a followed fic (feature 6). */
export type UpdateRequest = FicRef & {
  /** The stored chapter count when the check enqueued this. */
  fromChapters: number;
  /** The AO3 count the check read. */
  toChapters: number;
  /** R5.8: file name of the previously delivered file, deleted after the new one is uploaded. */
  replaces?: string;
};

/** Result of {@link Pipeline.deliverUpdate}. */
export type UpdateDelivery =
  | { kind: "delivered" }
  /** Enqueued; `ao3Unreachable` is true when the download failed with a rate limit or network error. */
  | { kind: "queued"; ao3Unreachable: boolean }
  /** Permanent failure on the first attempt: nothing enqueued, the owner was told once. */
  | { kind: "failed"; detail: string }
  | { kind: "in-queue" }
  | { kind: "cooling-down"; until: number };

export type Pipeline = {
  /** Handles one message from the owner, end to end. Never throws. */
  handle(text: string, reply: Send): Promise<void>;
  /** Retries the due queue items, one after the other. Never throws for a single item's failure. */
  processDue(due: readonly QueueItem[], notify: Send): Promise<void>;
  /**
   * Feature 6: one metadata-only run for a followed fic, inside the same chain as every delivery.
   * Makes no request when the fic has a queue item (R6.4) or AO3 is cooling down (R5.7). Rethrows a
   * `DownloadLaunchError`.
   */
  checkMeta(ref: FicRef & { fallbackTitle: string }): Promise<MetaCheck>;
  /**
   * Feature 6: delivers a grown (or replaced) followed fic through the same download → upload →
   * notice sequence as a manual link, inside the same chain. No acknowledgement is sent.
   */
  deliverUpdate(req: UpdateRequest, notify: Send): Promise<UpdateDelivery>;
  /**
   * Kindle wait queue (S4): spools a document the Kindle could not take and enqueues it at stage
   * `upload` (`fetch` downloads it to the path given, inside the item's spool directory). Rejects,
   * with the spool cleaned and nothing queued, when the fetch or the enqueue fails.
   */
  queueDocument(input: {
    fileName: string;
    folder: string;
    detail: string;
    /** The owner already pressed Replace (S4): the retry copies over a same-name file without asking. */
    overwrite?: boolean;
    fetch: (destPath: string) => Promise<void>;
  }): Promise<void>;
  /**
   * Kindle wait queue (S5): the owner's answer to the Replace / Keep question of a queued document,
   * identified by its queue item id (so the buttons survive a restart). Runs inside the same chain as
   * every delivery. Replace copies it over and removes the item; Keep removes the item and its spool
   * file; an id that is no longer a queued document gets the expired-question reply. Never throws.
   */
  answerQueuedDocument(id: string, action: "replace" | "keep", reply: Send): Promise<void>;
  /** R8.3: removes every queue item for this work and its spool files; resolves how many. Never touches the Kindle. */
  discardQueued(ref: FicRef): Promise<number>;
};

/** Tail of the subprocess's stderr, when the error carries one: for the logs, never for the owner. */
function stderrOf(err: unknown): string | undefined {
  return err instanceof DownloadFailedError || err instanceof UploadFailedError
    ? err.stderr
    : undefined;
}

/**
 * The whole log line for a download AO3 refused with a 429. Its traceback is long and always the
 * same, so it is left out; any other failure still logs its error and stderr.
 */
const RATE_LIMITED_LOG = "download failed -> 429 Client Error: Too Many Requests";

/** The AO3 work id of a queued request (its `url` is canonical), or the url itself if it has none. */
function workIdOf(url: string): string {
  const link = extractWorkLink(url);
  return link.ok ? link.workId : url;
}

/** A queued item's spool file is gone: it can never be sent, so it is dropped as a permanent failure. */
class SavedCopyLost extends Error {
  constructor(readonly name: string) {
    super(`the saved copy of ${name} is missing`);
  }
}

/**
 * Whether the saved copy is still a regular file. Only a definite "not there" (ENOENT, ENOTDIR) is
 * `false`; any other stat error rejects, so a transient I/O problem never drops a book (T5c).
 */
export async function regularFileExists(
  path: string,
  statFn: (path: string) => Promise<{ isFile(): boolean }> = stat,
): Promise<boolean> {
  try {
    return (await statFn(path)).isFile();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

/** The short error text kept in the queue and shown on give-up. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Builds the delivery pipeline shared by new requests and retries.
 *
 * New request: validate the link → acknowledge → download into the spool → send → confirm. On a
 * failure the error is classified ({@link classifyFailure}): a transient one is enqueued at the
 * stage it failed in, keeping the EPUB if it was already downloaded, and the owner is told once
 * that it will be retried (R1.1, R1.3, R6.1); a permanent one is reported as in feature 1 and the
 * spool is cleaned (R1.2, R1.4).
 *
 * Retry: only the item's stage runs (R3.1). A download that succeeds is promoted to `upload` and
 * the upload follows at once (R3.2). Delivered → removed, spool cleaned, owner notified with the
 * title (R6.2, R5.2). Transient failure → `recordFailure` schedules the next step silently (R6.3),
 * or gives up past the window: spool cleaned and owner told the last error (R4, R6.4). A permanent
 * failure on a retry is removed and reported.
 *
 * Kindle wait (kindle-wait-queue): an upload-stage item (the EPUB is in the spool) never gives up;
 * past the ladder it is retried every `kindleRetryMs` and the owner is told once to check the Kindle.
 *
 * Rate-limit deferral: when the window runs out while AO3 still answers 429, the item is kept as
 * deferred (spool and all), the owner is told once, and it is retried every `deferredRetryMs`
 * until `deferredGiveUpAfterMs` after its first enqueue. While any item is deferred, a new link is
 * deferred straight away (to the earliest deferred attempt) instead of hitting AO3 again.
 *
 * All download/upload work, from requests and retries alike, runs one at a time through a single
 * promise chain: AO3 sees one request at a time and two fic scp never race for the Kindle. Documents
 * sent as files (documents/flow.ts) do not join this chain; by default they go to a different folder.
 */
export function createPipeline(config: RequestConfig, deps: PipelineDeps): Pipeline {
  const { logger, spool, queue } = deps;
  const windowMinutes = Math.round(config.giveUpAfterMs / 60_000);
  const deferredLimitHours = Math.round(config.deferredGiveUpAfterMs / 3_600_000);
  const now = deps.now ?? Date.now;
  const fetchMeta = deps.fetchMeta ?? defaultFetchFicMeta;
  const removeFromKindle = deps.removeFromKindle ?? defaultRemoveFromKindle;
  const exists = deps.exists ?? existsOnKindle;
  const fetchFromKindle = deps.fetchFromKindle ?? defaultFetchFromKindle;
  const inspect = deps.inspect ?? defaultInspectFile;
  const savedCopyExists = deps.savedCopyExists ?? regularFileExists;

  /** Before any Kindle copy of a queued item: its spool file must still be there, else it is permanent. */
  const requireSavedCopy = async (item: QueueItem): Promise<void> => {
    if (item.epubPath === undefined) return; // damaged items keep their existing "no EPUB" handling
    let exists: boolean;
    try {
      exists = await savedCopyExists(item.epubPath);
    } catch (err) {
      // Cannot tell (EACCES, EIO…): never drop the book on a doubt; the copy itself will decide (T5c).
      logger.warn("could not check the saved copy; trying the copy anyway", { id: item.id, error: err });
      return;
    }
    if (!exists) throw new SavedCopyLost(item.fileName ?? item.title ?? item.url);
  };

  const uploadOptions: UploadOptions = {
    sshKeyPath: config.sshKeyPath,
    kindleUser: config.kindleUser,
    kindleHost: config.kindleHost,
    port: config.kindlePort,
    remotePath: config.remotePath,
    connectTimeoutSec: config.sshConnectTimeoutSec,
    timeoutMs: config.uploadTimeoutMs,
  };

  /**
   * The last AO3 rate limit seen on a retry (in memory only). A deferred download that became due
   * at or before it is not sent to AO3: the limit is still on, so it waits another deferral (S6).
   */
  let lastRateLimit: { at: number; error: string } | undefined;

  let chain: Promise<unknown> = Promise.resolve();
  /** Runs `work` after every earlier piece of work has finished. */
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = chain.then(work, work);
    chain = result.catch(() => undefined);
    return result;
  };

  /** A failed Telegram send is logged and ignored: it must not abort a delivery. */
  const safely = async (send: Send, message: string, action?: DeliveryAction): Promise<void> => {
    try {
      await (action === undefined ? send(message) : send(message, action));
    } catch (err) {
      logger.warn("could not send a Telegram message", { error: err });
    }
  };

  const discard = async (id: string): Promise<void> => {
    await spool.discard(id).catch((err: unknown) => {
      logger.warn("could not clean the spool", { id, error: err });
    });
  };

  const download = async (id: string, url: string, workId: string): Promise<DownloadResult> => {
    const dir = await spool.prepare(id);
    const result = await deps.download(url, dir, { timeoutMs: config.downloadTimeoutMs, workId });
    if (result.metaWarning !== undefined) logger.warn(result.metaWarning, { workId, id });
    return result;
  };

  const queueDocument: Pipeline["queueDocument"] = async (input) => {
    const id = deps.newId();
    try {
      const dir = await spool.prepare(id);
      const epubPath = join(dir, input.fileName);
      await input.fetch(epubPath);
      await queue.enqueue({
        id,
        url: `document:${input.fileName}`,
        stage: "upload",
        epubPath,
        title: input.fileName,
        kind: "document",
        remoteFolder: input.folder,
        fileName: input.fileName,
        ...(input.overwrite === true && { overwrite: true as const }),
        error: input.detail,
      });
      logger.info("document enqueued", { id, fileName: input.fileName });
    } catch (err) {
      await discard(id);
      throw err;
    }
  };

  /** The folder, name and file of a queued document; a damaged item is an error (removed as permanent). */
  const documentParts = (item: QueueItem): { epubPath: string; remoteFolder: string; fileName: string } => {
    const { epubPath, remoteFolder, fileName } = item;
    if (epubPath === undefined || remoteFolder === undefined || fileName === undefined) {
      throw new Error(`queue item ${item.id} is a document without its file, folder or name`);
    }
    return { epubPath, remoteFolder, fileName };
  };

  /** Copies the spooled document into its folder, then removes the item and its spool file and says so. */
  const copyDocument = async (item: QueueItem, notify: Send): Promise<void> => {
    const { epubPath, remoteFolder, fileName } = documentParts(item);
    await deps.upload(epubPath, { ...uploadOptions, remotePath: remoteFolder });
    logger.info("document delivered on retry", { id: item.id, fileName });
    await queue.remove(item.id);
    await discard(item.id);
    await safely(notify, documentMessages.docDelivered(fileName));
  };

  /**
   * S5: what the question says about the two copies, or `undefined` when either cannot be read. The
   * Kindle copy is copied back into a temp dir (never the spool) that is always removed; two AO3
   * FanFicFare EPUBs are compared by chapters, anything else by size and date.
   */
  const compareCopies = async (item: QueueItem): Promise<CopyComparison | undefined> => {
    const { epubPath, remoteFolder, fileName } = documentParts(item);
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), "bookcarrier-compare-"));
      const queuedInfo = await inspect(epubPath);
      const local = join(dir, `kindle-copy${extname(fileName)}`);
      const { modifiedAt } = await fetchFromKindle(`${remoteFolder}${fileName}`, local, uploadOptions);
      const kindleInfo = await inspect(local);
      if (queuedInfo.ao3Chapters !== undefined && kindleInfo.ao3Chapters !== undefined) {
        return { kind: "chapters", queued: queuedInfo.ao3Chapters, kindle: kindleInfo.ao3Chapters };
      }
      return {
        kind: "files",
        queued: { sizeBytes: queuedInfo.sizeBytes, at: item.firstQueuedAt },
        kindle: { sizeBytes: kindleInfo.sizeBytes, at: modifiedAt },
      };
    } catch (err) {
      logger.warn("could not compare the queued document with the one on the Kindle", { id: item.id, error: err });
      return undefined;
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  /**
   * A queued document's retry (S4, S5): copies the spooled file into its Kindle folder. When a file of
   * that name is already there (and the owner has not approved overwriting) it is never overwritten:
   * the owner is asked Replace / Keep ONCE, and the item is paused (`awaitingDecision`) until the answer.
   */
  const deliverDocument = async (item: QueueItem, notify: Send): Promise<void> => {
    const { remoteFolder, fileName } = documentParts(item);
    if (item.overwrite !== true && (await exists(`${remoteFolder}${fileName}`, uploadOptions))) {
      const question = documentMessages.alreadyExistsQueued(fileName, await compareCopies(item));
      try {
        await notify(question, { action: "overwrite", itemId: item.id });
      } catch (err) {
        logger.warn("could not send the overwrite question", { id: item.id, error: err });
        throw new QuestionNotSent(fileName);
      }
      // Sent first, paused after: a crash in between asks again after a restart instead of never.
      await queue.markAwaitingDecision(item.id).catch((err: unknown) => {
        logger.error("could not pause the queued document after asking", { id: item.id, error: err });
      });
      logger.info("queued document already on the Kindle; asked the owner", { id: item.id, fileName });
      return;
    }
    await copyDocument(item, notify);
  };

  const answerQueuedDocument: Pipeline["answerQueuedDocument"] = (id, action, reply) =>
    exclusive(async () => {
      const item = queue.items().find((i) => i.id === id && i.kind === "document");
      if (item === undefined) {
        logger.info("answer for a queued document that is no longer queued", { id, action });
        await safely(reply, documentMessages.confirmationExpired);
        return;
      }
      logger.info("queued document answer", { id, action, fileName: item.fileName });
      if (action === "keep") {
        // Outside the Replace catch: a failed Keep must never record an overwrite (review R3-001).
        await queue.remove(id);
        await discard(id);
        await safely(reply, documentMessages.queuedKept(item.fileName ?? item.title ?? id));
        return;
      }
      try {
        await requireSavedCopy(item);
        await copyDocument(item, reply);
      } catch (err) {
        // Replace: the owner approved, so a retry must not ask again whatever made the copy fail.
        await queue.approveOverwrite(id).catch((approveErr: unknown) => {
          logger.error("could not keep the approved overwrite", { id, error: approveErr });
        });
        await failedRetry(item, err, reply);
      }
    }).catch(async (err: unknown) => {
      logger.error("could not answer a queued document", { id, error: err });
      await safely(reply, documentMessages.unexpected);
    });

  /** Runs an `updates` hook; a failure is logged and never changes the delivery or the queue. */
  const hook = (workId: string, call: (updates: NonNullable<PipelineDeps["updates"]>) => void): void => {
    if (deps.updates === undefined) return;
    try {
      call(deps.updates);
    } catch (err) {
      logger.error("an update hook failed", { workId, error: err });
    }
  };

  /**
   * R5.8: after the new file is uploaded, deletes the previously delivered one. Never throws: a
   * failure or an unusable name is a warning and the delivery stands. `replaces` comes from state
   * files, so it must be a plain file name that cannot reach outside `remotePath`.
   */
  const deleteReplaced = async (
    replaces: string | undefined,
    newEpubPath: string,
    workId: string,
  ): Promise<void> => {
    if (replaces === undefined) return;
    if (replaces === "" || replaces === "." || replaces === ".." || replaces.includes("/") || replaces.includes("\0")) {
      logger.warn("not deleting the previous file: unsafe file name", { workId, file: replaces });
      return;
    }
    if (replaces === basename(newEpubPath)) return;
    const dir = config.remotePath.endsWith("/") ? config.remotePath : `${config.remotePath}/`;
    try {
      await removeFromKindle(`${dir}${replaces}`, uploadOptions);
    } catch (err) {
      logger.warn("could not delete the previous file from the Kindle", { workId, file: replaces, error: err });
    }
  };

  /**
   * The delivery message of a delivered fic and the action that goes with it (R3.1, R6.2, R6.4).
   * A follows failure is logged and the plain message is used: the fic was delivered either way.
   */
  const deliveryNotice = async (
    title: string,
    meta: FicMeta | undefined,
    updateFrom?: number,
  ): Promise<{ text: string; action?: DeliveryAction }> => {
    try {
      const outcome = await deps.follows.onDelivered(meta);
      switch (outcome.kind) {
        case "offer":
          if (meta !== undefined) return { text: messages.delivered(title), action: { action: "follow", workId: meta.workId } };
          break;
        case "updated":
          if (meta !== undefined) {
            // R6.6: new chapters only when the delivered count is above what the check stored.
            const added = updateFrom === undefined ? 0 : meta.chapters - updateFrom;
            if (added > 0) {
              return {
                text: messages.deliveredNewChapters(meta.title, added),
                action: { action: "unfollow", workId: meta.workId },
              };
            }
            return {
              text: messages.deliveredFollowUpdated(title, outcome.chapters),
              action: { action: "unfollow", workId: meta.workId },
            };
          }
          break;
        case "completed":
          return { text: messages.deliveredCompletedUnfollowed(title) };
        case "none":
          break;
      }
    } catch (err) {
      logger.error("could not record the delivery in the follows file", { workId: meta?.workId, error: err });
    }
    return { text: messages.delivered(title) };
  };

  /**
   * S7: the queued copy of this work that a newer version may replace: a fic already downloaded (stage
   * `upload`, not a document) whose chapter count is known (`updateTo` of an update, else `meta.chapters`).
   * `undefined` when there is none, or when the work has ANY other queue item (e.g. a download-stage one).
   */
  const replaceableCopy = (ref: FicRef): { item: QueueItem; chapters: number } | undefined => {
    const items = queue.items().filter((item) => item.url === ref.url);
    const [item] = items;
    if (items.length !== 1 || item === undefined) return undefined;
    if (item.stage !== "upload" || item.kind === "document" || item.epubPath === undefined) return undefined;
    const chapters = item.updateTo ?? item.meta?.chapters;
    return chapters === undefined ? undefined : { item, chapters };
  };

  /** R6.4, R5.7: the two reasons the daily check makes no AO3 request for a fic (decided inside the chain). */
  const queueGuard = (ref: FicRef): { kind: "in-queue" } | { kind: "cooling-down"; until: number } | undefined => {
    // S7: a downloaded copy waiting for the Kindle does not stop the check: a newer version replaces it.
    if (replaceableCopy(ref) === undefined && queue.items().some((item) => item.url === ref.url)) {
      return { kind: "in-queue" };
    }
    const until = queue.cooldownUntil();
    return until === undefined ? undefined : { kind: "cooling-down", until };
  };

  const deliverUpdate = (req: UpdateRequest, notify: Send): Promise<UpdateDelivery> =>
    exclusive(async () => {
      const guard = queueGuard(req);
      if (guard !== undefined) return guard;
      // S7: re-read the live queue here, inside the chain (a retry may have delivered or changed the item).
      const copy = replaceableCopy(req);
      if (copy !== undefined && req.toChapters <= copy.chapters) return { kind: "in-queue" };
      const old = copy?.item;
      return deliver({
        id: deps.newId(),
        url: req.url,
        workId: req.workId,
        say: (message) => safely(notify, message),
        notify,
        update: {
          // The range covers everything not yet delivered: an older queued update already knows where it started.
          fromChapters: old?.updateFrom ?? req.fromChapters,
          toChapters: req.toChapters,
          ...((old?.replaces ?? req.replaces) !== undefined && { replaces: old?.replaces ?? req.replaces }),
        },
        ...(old !== undefined && { replacing: old }),
      });
    });

  const handle = async (text: string, reply: Send): Promise<void> => {
    const say = (message: string) => safely(reply, message);

    const link = extractWorkLink(text);
    if (!link.ok) {
      await say(link.reason === "no-ao3-link" ? messages.noLink : messages.unsupportedLink);
      return;
    }

    const id = deps.newId();

    // S6: AO3 is cooling down (some request is deferred by its rate limit): do not hit it again.
    const cooldownUntil = queue.cooldownUntil();
    if (cooldownUntil !== undefined) {
      try {
        await queue.enqueue({
          id,
          url: link.canonicalUrl,
          stage: "download",
          error: messages.rateLimitedReason,
          deferredUntil: cooldownUntil,
        });
        logger.info("deferred during the AO3 cooldown", { workId: link.workId, id, cooldownUntil });
        await say(messages.deferredNew(cooldownUntil - now(), deferredLimitHours));
        return;
      } catch (err) {
        logger.error("could not defer during the cooldown; trying now", { workId: link.workId, error: err });
      }
    }

    await say(messages.ack);
    logger.info("request accepted", { workId: link.workId, id });

    await exclusive(() => deliver({ id, url: link.canonicalUrl, workId: link.workId, say, notify: reply }));
  };

  /**
   * The download → upload → notice → discard sequence of one request, shared by every entry point.
   * It runs inside `exclusive`; the owner-facing texts go through `say` (replies) and `notify`.
   */
  const deliver = async (req: {
    id: string;
    url: string;
    workId: string;
    say: (message: string) => Promise<void>;
    notify: Send;
    /** Set by `deliverUpdate`: the check started this delivery (R6). */
    update?: { fromChapters: number; toChapters: number; replaces?: string };
    /** S7: the older queued copy this delivery replaces; removed (with its spool) once the new one is delivered or queued. */
    replacing?: QueueItem;
  }): Promise<DeliverOutcome> => {
    const { id, url, workId, say, notify, update, replacing } = req;
    /** S7: the older copy goes away only once the newer one is safe (delivered or queued); never throws. */
    const dropReplaced = async (): Promise<void> => {
      if (replacing === undefined) return;
      try {
        await queue.remove(replacing.id);
      } catch (err) {
        logger.error("could not remove the replaced queue item", { id: replacing.id, error: err });
      }
      await discard(replacing.id);
    };
    let result: DownloadResult | undefined;
    try {
      result = await download(id, url, workId);
      await deps.upload(result.filePath, uploadOptions);
      logger.info("delivered", { workId, title: result.title });
      await deleteReplaced(update?.replaces, result.filePath, workId);
      await dropReplaced();
      const notice = await deliveryNotice(result.title, result.meta, update?.fromChapters);
      await safely(notify, notice.text, notice.action);
      if (update === undefined) hook(workId, (u) => u.deliveredManually(workId));
      await discard(id);
      return { kind: "delivered" };
    } catch (err) {
      if (isRateLimited(err)) logger.warn(RATE_LIMITED_LOG, { workId });
      else logger.error("request failed", { workId, error: err, stderr: stderrOf(err) });
      if (replacing !== undefined && result === undefined && classifyFailure(err) === "transient") {
        // S7: the newer download failed; the older copy keeps waiting, nothing new is queued.
        await discard(id);
        const ao3 = ao3FailureOf(err);
        if (ao3 === "rate-limited" || ao3 === "network") {
          return { kind: "cooling-down", until: now() + config.deferredRetryMs };
        }
        return { kind: "in-queue" };
      }
      if (classifyFailure(err) === "transient") {
        try {
          await queue.enqueue({
            id,
            url,
            stage: result === undefined ? "download" : "upload",
            ...(result !== undefined && {
              epubPath: result.filePath,
              title: result.title,
              ...(result.meta !== undefined && { meta: result.meta }),
            }),
            error: errorText(err),
            ...(update !== undefined && {
              updateFrom: update.fromChapters,
              updateTo: update.toChapters,
              ...(update.replaces !== undefined && { replaces: update.replaces }),
            }),
            ...(replacing?.waitingForKindle === true && { waitingForKindle: true as const }),
          });
          logger.info("enqueued", { workId, id });
          await dropReplaced();
          // S7: a replacement says nothing new: the owner already got the enqueue (or the wait) notice for the older copy.
          if (replacing === undefined) {
            await say(
              result === undefined
                ? messages.queuedDownload(errorText(err), windowMinutes)
                : messages.queuedUpload(result.title, errorText(err)),
            );
          }
          return {
            kind: "queued",
            ao3Unreachable:
              result === undefined && ["rate-limited", "network"].includes(ao3FailureOf(err)),
          };
        } catch (enqueueErr) {
          logger.error("could not enqueue", { workId, error: enqueueErr });
        }
      }
      await say(failureMessage(err, result?.title));
      await discard(id);
      if (update !== undefined) hook(workId, (u) => u.gaveUp({ workId, chapters: update.toChapters }));
      return { kind: "failed", detail: errorText(err) };
    }
  };

  /** R6.8: tells the check that the queue dropped an update it started (items without `updateTo` are not its). */
  const gaveUpHook = (item: QueueItem): void => {
    const { updateTo } = item;
    if (updateTo === undefined) return;
    const workId = workIdOf(item.url);
    hook(workId, (u) => u.gaveUp({ workId, chapters: updateTo }));
  };

  /**
   * What a failed attempt on `current` does (retry or a Replace answer): a permanent failure removes
   * the item and says so; a transient one is recorded and rescheduled, with the one-time notices.
   */
  const failedRetry = async (current: QueueItem, err: unknown, notify: Send): Promise<void> => {
    if (err instanceof SavedCopyLost) {
      logger.warn("the saved copy of a queued item is missing; dropping it", { id: current.id, name: err.name });
      await queue.remove(current.id);
      await discard(current.id);
      await safely(notify, messages.savedCopyLost(err.name));
      gaveUpHook(current);
      return;
    }
    if (isRateLimited(err)) logger.warn(RATE_LIMITED_LOG, { workId: workIdOf(current.url) });
    else logger.warn("retry failed", { id: current.id, error: err, stderr: stderrOf(err) });
    if (
      !(err instanceof RateLimitStillOn) &&
      !(err instanceof QuestionNotSent) &&
      classifyFailure(err) === "permanent"
    ) {
      await queue.remove(current.id);
      await discard(current.id);
      await safely(notify, failureMessage(err, current.title));
      gaveUpHook(current);
      return;
    }
    const name = current.title ?? current.url;
    const rateLimited = err instanceof RateLimitStillOn || isRateLimited(err);
    if (rateLimited && !(err instanceof RateLimitStillOn)) {
      lastRateLimit = { at: now(), error: errorText(err) };
    }
    const outcome = await queue.recordFailure(current.id, errorText(err), { rateLimited });
    if (err instanceof QuestionNotSent) {
      // Not an unreachable Kindle: no "check your Kindle" notice. Kept queued, asked again next time.
      logger.warn("queued document already on the Kindle; could not ask the owner", { id: current.id, fileName: err.fileName });
      return;
    }
    if (outcome.deferred) {
      // S1, S5: the window ran out under AO3's rate limit; kept (with its spool) for later.
      logger.warn("deferred by the AO3 rate limit", {
        id: current.id,
        nextAttemptAt: outcome.item.nextAttemptAt,
      });
      await safely(
        notify,
        messages.deferred(name, outcome.item.nextAttemptAt - now(), deferredLimitHours),
      );
      return;
    }
    if (outcome.waitingForKindle) {
      // kindle-wait-queue S1–S3: the book is in hand, only the Kindle is missing; told once, kept.
      logger.warn("waiting for the Kindle", { id: current.id, nextAttemptAt: outcome.item.nextAttemptAt });
      await safely(notify, messages.waitingForKindle(name, outcome.item.nextAttemptAt - now()));
      return;
    }
    if (!outcome.giveUp) return;
    logger.warn("gave up", { id: current.id, lastError: outcome.item.lastError });
    await discard(current.id);
    await safely(
      notify,
      outcome.item.deferred === true
        ? messages.gaveUpDeferred(name, outcome.item.lastError, deferredLimitHours)
        : messages.gaveUp(name, outcome.item.lastError, windowMinutes),
    );
    gaveUpHook(current);
  };

  /** One retry of one item; every outcome ends with the item updated or removed. */
  const retry = async (item: QueueItem, notify: Send): Promise<void> => {
    // The snapshot may be stale (answered or removed since it was taken); a paused item is never retried (S5).
    const live = queue.items().find((i) => i.id === item.id);
    if (live === undefined || live.awaitingDecision === true) {
      logger.info("not retrying: the item is gone or waiting for the owner's answer", { id: item.id });
      return;
    }
    let current = item;
    const cooling =
      lastRateLimit !== undefined &&
      current.deferred === true &&
      current.stage === "download" &&
      current.nextAttemptAt <= lastRateLimit.at;
    try {
      if (cooling && lastRateLimit !== undefined) {
        logger.info("AO3 still rate-limiting; not retrying this deferred download now", { id: current.id });
        throw new RateLimitStillOn(lastRateLimit.error);
      }
      if (current.stage === "download") {
        const workId = extractWorkLink(current.url);
        const result = await download(current.id, current.url, workId.ok ? workId.workId : "unknown");
        current = await queue.promoteToUpload(current.id, result.filePath, result.title, result.meta);
      }
      if (item.stage === "upload") await requireSavedCopy(current);
      if (current.kind === "document") {
        await deliverDocument(current, notify);
        return;
      }
      if (current.epubPath === undefined) throw new Error(`queue item ${current.id} has no EPUB`);
      await deps.upload(current.epubPath, uploadOptions);
      logger.info("delivered on retry", { id: current.id, title: current.title });
      await deleteReplaced(current.replaces, current.epubPath, workIdOf(current.url));
      await queue.remove(current.id);
      await discard(current.id);
      const notice = await deliveryNotice(current.title ?? current.url, current.meta, current.updateFrom);
      await safely(notify, notice.text, notice.action);
      if (current.updateFrom === undefined) {
        const workId = workIdOf(current.url);
        hook(workId, (u) => u.deliveredManually(workId));
      }
    } catch (err) {
      await failedRetry(current, err, notify);
    }
  };

  const processDue = async (due: readonly QueueItem[], notify: Send): Promise<void> => {
    for (const item of due) {
      await exclusive(() => retry(item, notify)).catch((err: unknown) => {
        logger.error("could not process a queued item", { id: item.id, error: err });
      });
    }
  };

  const checkMeta = (ref: FicRef & { fallbackTitle: string }): Promise<MetaCheck> =>
    exclusive(async () => {
      const guard = queueGuard(ref);
      if (guard !== undefined) return guard;
      const id = deps.newId();
      try {
        const dir = await spool.prepare(id);
        return await fetchMeta(ref.url, dir, {
          timeoutMs: config.downloadTimeoutMs,
          workId: ref.workId,
          fallbackTitle: ref.fallbackTitle,
        });
      } finally {
        await discard(id);
      }
    });

  const discardQueued = (ref: FicRef): Promise<number> =>
    exclusive(async () => {
      const matching = queue.items().filter((item) => item.url === ref.url);
      for (const item of matching) {
        await queue.remove(item.id);
        await discard(item.id);
      }
      return matching.length;
    });

  return { handle, processDue, checkMeta, discardQueued, deliverUpdate, queueDocument, answerQueuedDocument };
}

/** What `deliver` reports back; `handle` ignores it, `deliverUpdate` returns it. */
type DeliverOutcome =
  | { kind: "delivered" }
  | { kind: "in-queue" }
  | { kind: "cooling-down"; until: number }
  | { kind: "queued"; ao3Unreachable: boolean }
  | { kind: "failed"; detail: string };

/** A deferred download skipped because AO3 answered 429 since it became due; carries that error. */
class RateLimitStillOn extends Error {}

/** The Replace / Keep question of a queued document could not be sent: the item is not paused and is retried later. */
class QuestionNotSent extends Error {
  constructor(readonly fileName: string) {
    super(`could not ask whether to replace “${fileName}” on the Kindle`);
  }
}
