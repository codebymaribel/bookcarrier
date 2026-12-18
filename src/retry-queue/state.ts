import type { FicMeta } from "../fanfic/index.js";
import { createJsonFileStore, type JsonFileStore, type JsonReadResult } from "../shared/index.js";

export type Stage = "download" | "upload";

/** One pending request (design.md, "State shape"). */
export type QueueItem = {
  /** uuid v4, generated on enqueue; also the name of its spool sub-directory. */
  id: string;
  /** Canonical AO3 work URL. */
  url: string;
  /** The stage it is in: only this stage is retried (R3.1). */
  stage: Stage;
  /** Path of the EPUB in the spool; present only when `stage === "upload"`. */
  epubPath?: string;
  /** Known once the download succeeded; used in the delivery and give-up messages. */
  title?: string;
  /**
   * Chapter metadata from the download (feature 5, R2.5), kept so a delivery made by a retry can
   * still offer Follow. Independent of `deferred`. Absent in files written before the feature (R2.6).
   */
  meta?: FicMeta;
  /** Failed retries so far (the failure that enqueued it is not counted). */
  attempts: number;
  /** Epoch ms of the first enqueue: the basis of the give-up window, never reset. */
  firstQueuedAt: number;
  /** Epoch ms of the next attempt. */
  nextAttemptAt: number;
  /** Last error, for the give-up message (R6.4). */
  lastError: string;
  /**
   * Set once AO3's rate limit outlasted the short retry window: the item is then retried every few
   * hours instead of along the backoff ladder (rate-limit deferral, S1). Absent on ordinary items.
   */
  deferred?: boolean;
  /**
   * Set once an upload-stage item outlasted the backoff ladder: the book is in hand and only the
   * Kindle is missing, so it is retried every `kindleRetryMs` with no limit (kindle-wait-queue S1, S2).
   * Marks that the owner was already told (S3). Absent on every other item.
   */
  waitingForKindle?: true;
  /**
   * Daily-check update (feature 6): chapters the follow had when the update was requested, the count
   * AO3 reported, and the file name of the previous EPUB on the Kindle to delete after the upload
   * (R5.8). Absent on a manual link and in files written before the feature.
   */
  updateFrom?: number;
  updateTo?: number;
  replaces?: string;
  /**
   * Kindle wait queue (S4, S6): set on a document sent to the bot as a file (EPUB, MOBI, PDF), queued at
   * stage `upload` while the Kindle was unreachable. `epubPath` then holds the spooled file (named
   * `fileName`, whatever its format), `remoteFolder` the Kindle folder it goes to, and `url` is only a
   * label. Absent on fics and in files written before the feature: an older daemon ignores these fields.
   */
  kind?: "document";
  remoteFolder?: string;
  fileName?: string;
  /**
   * Kindle wait queue (S5): a queued document found a same-name file on the Kindle and the owner was
   * asked Replace / Keep. Set once the question is sent; the scheduler skips the item until the owner
   * answers (the buttons carry this item's `id`, so they survive a restart). Absent otherwise.
   */
  awaitingDecision?: true;
  /**
   * Kindle wait queue (S4): the owner already pressed Replace for this document, so the retry copies
   * over a same-name file without asking again. Absent otherwise.
   */
  overwrite?: true;
};

/** The whole persisted file. `version` exists so a later format change can recognize old files. */
export type QueueState = {
  version: 1;
  items: QueueItem[];
};

/** `corruptBackup` is set when the file existed but was unreadable: where it was moved to (R2.5). */
export type ReadResult = JsonReadResult<QueueState>;

export type StateStore = JsonFileStore<QueueState>;

export function emptyState(): QueueState {
  return { version: 1, items: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === "string";

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v !== "";

function isFicMeta(value: unknown): value is FicMeta {
  return (
    isRecord(value) &&
    isNonEmptyString(value["workId"]) &&
    isNonEmptyString(value["url"]) &&
    typeof value["title"] === "string" &&
    typeof value["author"] === "string" &&
    typeof value["chapters"] === "number" &&
    Number.isSafeInteger(value["chapters"]) &&
    value["chapters"] > 0 &&
    (value["status"] === "in-progress" || value["status"] === "completed" || value["status"] === "unknown")
  );
}

const isPositiveSafeInteger = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isFileName = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.includes("/");

/**
 * Drops a `meta` that is not a valid {@link FicMeta} (R2.5, R2.6), an invalid `meta.remoteFile`, and
 * invalid update fields (feature 6); the item itself is always kept.
 */
function sanitizeItem(item: QueueItem): QueueItem {
  const { meta, updateFrom, updateTo, replaces, waitingForKindle, kind, remoteFolder, fileName, awaitingDecision, overwrite, ...rest } =
    item;
  let validMeta: FicMeta | undefined;
  if (meta !== undefined && isFicMeta(meta)) {
    const { remoteFile, ...metaRest } = meta;
    validMeta = isFileName(remoteFile) ? meta : metaRest;
  }
  return {
    ...rest,
    ...(validMeta !== undefined && { meta: validMeta }),
    ...(isPositiveSafeInteger(updateFrom) && { updateFrom }),
    ...(isPositiveSafeInteger(updateTo) && { updateTo }),
    ...(isFileName(replaces) && { replaces }),
    ...(waitingForKindle === true && { waitingForKindle }),
    ...(kind === "document" && { kind }),
    ...(isNonEmptyString(remoteFolder) && { remoteFolder }),
    ...(isFileName(fileName) && { fileName }),
    ...(awaitingDecision === true && { awaitingDecision }),
    ...(overwrite === true && { overwrite }),
  };
}

function isQueueItem(value: unknown): value is QueueItem {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["url"] === "string" &&
    (value["stage"] === "download" || value["stage"] === "upload") &&
    isOptionalString(value["epubPath"]) &&
    isOptionalString(value["title"]) &&
    isFiniteNumber(value["attempts"]) &&
    isFiniteNumber(value["firstQueuedAt"]) &&
    isFiniteNumber(value["nextAttemptAt"]) &&
    typeof value["lastError"] === "string" &&
    (value["deferred"] === undefined || typeof value["deferred"] === "boolean")
  );
}

/** Validates the parsed JSON; `undefined` when it is not a version-1 state. */
function parseState(raw: unknown): QueueState | undefined {
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["items"])) return undefined;
  if (!raw["items"].every(isQueueItem)) return undefined;
  return { version: 1, items: raw["items"].map(sanitizeItem) };
}

/**
 * Reads and writes the queue's JSON file, through {@link createJsonFileStore}.
 *
 * - `read()`: a missing file is an empty queue (R2.4). A file that is not valid JSON, or not a
 *   version-1 state, is moved aside to `<path>.corrupt-<now>` and reported in `corruptBackup`, so
 *   the caller can notify the owner (R2.5). Other read errors are thrown.
 * - `write()`: atomic and chained (R2.2); see {@link createJsonFileStore}.
 */
export function createStateStore(path: string, now: () => number = Date.now): StateStore {
  return createJsonFileStore(path, parseState, emptyState, now);
}
