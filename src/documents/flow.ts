import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Logger, logger as defaultLogger, type ResolvedConfig } from "../shared/index.js";
import { type DocumentInfo, validateDocument } from "./document.js";
import { documentFailureMessage, messages } from "./messages.js";
import { createPendingStore, type PendingOverwrite, type PendingStore } from "./pending.js";
import { existsOnKindle, type SshTarget, UploadFailedError, uploadToKindle } from "../kindle/index.js";
import { downloadTelegramFile, type TelegramFileDeps } from "./telegram-file.js";

/** How long an overwrite question stays answerable (R5.8). Not config: nobody asked for it. */
export const CONFIRMATION_TTL_MS = 10 * 60_000;

/** The slice of the config the document flow needs. */
export type DocumentConfig = Pick<
  ResolvedConfig,
  | "telegramToken"
  | "documentFolders"
  | "downloadTimeoutMs"
  | "uploadTimeoutMs"
  | "sshConnectTimeoutSec"
  | "kindlePort"
  | "sshKeyPath"
  | "kindleUser"
  | "kindleHost"
>;

/** Everything the flow touches outside itself, injectable so tests need no subprocess, disk or network. */
export type DocumentDeps = {
  exists: typeof existsOnKindle;
  /** `downloadTelegramFile`, bound to the token, the timeout and the bot's `getFile`. */
  download: (fileId: string, destPath: string) => Promise<void>;
  upload: typeof uploadToKindle;
  pending: PendingStore;
  /**
   * Kindle wait queue (S4): spools the file and queues it for a retry; `fetch` downloads it to the
   * given path. Provided by the pipeline, which owns the spool and the queue; without it (or when it
   * rejects) an unreachable Kindle is reported as before.
   */
  queueDocument?: (input: {
    fileName: string;
    folder: string;
    detail: string;
    /** The owner already pressed Replace: the retry must copy over a same-name file without asking. */
    overwrite?: boolean;
    fetch: (destPath: string) => Promise<void>;
  }) => Promise<void>;
  makeTempDir: () => Promise<string>;
  removeDir: (dir: string) => Promise<void>;
  logger: Logger;
};

/** What the flow needs from the chat, so tests need no grammY context. */
export type ChatIO = {
  reply: (text: string) => Promise<unknown>;
  /** Replies with the "Replace" / "Cancel" buttons for pending confirmation `id`. */
  askOverwrite: (text: string, id: string) => Promise<unknown>;
};

/** A document as the flow receives it: grammY's `Document`, reduced to what is used. */
export type IncomingDocument = DocumentInfo & { file_id: string; file_unique_id?: string };

export type DocumentFlow = {
  /** Handles one document from the owner. Never throws. */
  onDocument(doc: IncomingDocument, io: ChatIO): Promise<void>;
  /** Handles a tap on "Replace" / "Cancel". Never throws. */
  onDecision(id: string, action: "replace" | "cancel", io: ChatIO): Promise<void>;
};

/**
 * Builds the production `download`: `downloadTelegramFile` with the config's token and
 * `downloadTimeoutMs`, and the bot's `getFile` (R6.1, R6.2). The token stays inside this closure.
 */
export function telegramDownloader(
  config: Pick<ResolvedConfig, "telegramToken" | "downloadTimeoutMs">,
  getFile: TelegramFileDeps["getFile"],
  fetchImpl: typeof fetch = fetch,
): DocumentDeps["download"] {
  return (fileId, destPath) =>
    downloadTelegramFile(
      fileId,
      destPath,
      { token: config.telegramToken, timeoutMs: config.downloadTimeoutMs },
      { getFile, fetch: fetchImpl },
    );
}

/**
 * The document flow (design.md): validate → ack → existence check over ssh → either deliver at
 * once, or store a pending confirmation, ask, and return (R5.4). A decision takes the pending entry
 * and either reports "cancelled" or delivers.
 *
 * Delivery = temp dir → download from Telegram under the sanitized name → `scp` to the format's
 * folder → delete the temp dir in a `finally` (R7.1–R7.5). Every failure is reported. The one
 * exception (kindle-wait-queue S4): when the Kindle is unreachable (`UploadFailedError`, at the
 * existence check or the copy) and `queueDocument` is available, the document is handed to the retry
 * queue instead; permanent errors (e.g. a missing key) are still only reported. This module has no
 * access to the queue itself. A failed Telegram send is logged and ignored. Logs never carry the
 * token or the download URL (R6.5).
 */
export function createDocumentFlow(
  config: DocumentConfig,
  overrides: Partial<DocumentDeps> & Pick<DocumentDeps, "download">,
): DocumentFlow {
  const deps: DocumentDeps = {
    exists: existsOnKindle,
    upload: uploadToKindle,
    pending: createPendingStore({ ttlMs: CONFIRMATION_TTL_MS }),
    makeTempDir: () => mkdtemp(join(tmpdir(), "bookcarrier-doc-")),
    removeDir: (dir) => rm(dir, { recursive: true, force: true }),
    logger: defaultLogger,
    ...overrides,
  };
  const { logger } = deps;
  const formats = [...config.documentFolders.keys()];

  const target: SshTarget = {
    sshKeyPath: config.sshKeyPath,
    kindleUser: config.kindleUser,
    kindleHost: config.kindleHost,
    port: config.kindlePort,
    connectTimeoutSec: config.sshConnectTimeoutSec,
    timeoutMs: config.uploadTimeoutMs,
  };

  /** A failed Telegram send is logged and ignored: it must not abort a delivery. */
  const say = async (io: ChatIO, message: string): Promise<void> => {
    try {
      await io.reply(message);
    } catch (err) {
      logger.warn("could not send a Telegram message", { error: err });
    }
  };

  const stderrOf = (err: unknown): string | undefined =>
    err instanceof UploadFailedError ? err.stderr : undefined;

  /**
   * The Kindle is unreachable (transient, like a fic's upload): spool the document and queue it.
   * Resolves true when the owner was told it is queued; false when nothing was queued (no queue,
   * queuing failed) so the caller reports the failure as before.
   */
  const queueForKindle = async (
    entry: PendingOverwrite,
    err: unknown,
    io: ChatIO,
    overwrite = false,
  ): Promise<boolean> => {
    if (!(err instanceof UploadFailedError) || deps.queueDocument === undefined) return false;
    try {
      await deps.queueDocument({
        fileName: entry.safeName,
        folder: entry.folder,
        detail: err.message,
        ...(overwrite && { overwrite: true }),
        fetch: (destPath) => deps.download(entry.fileId, destPath),
      });
    } catch (queueErr) {
      logger.error("could not queue the document", { safeName: entry.safeName, error: queueErr });
      return false;
    }
    logger.info("document queued: Kindle unreachable", { safeName: entry.safeName, folder: entry.folder });
    await say(io, messages.queuedDocument(entry.safeName, err.message));
    return true;
  };

  /**
   * The single path to the Kindle, used by the direct case and by "Replace". Both are queueable when
   * the Kindle is unreachable; after "Replace" the queued item carries the approved overwrite
   * (`overwrite`), so its retry copies over the same-name file without asking again (S4).
   */
  const deliver = async (entry: PendingOverwrite, io: ChatIO, overwrite = false): Promise<void> => {
    const { safeName, folder } = entry;
    let dir: string | undefined;
    try {
      dir = await deps.makeTempDir();
      const localPath = join(dir, safeName);
      await deps.download(entry.fileId, localPath);
      await deps.upload(localPath, { ...target, remotePath: folder });
      logger.info("document delivered", { safeName, folder });
      await say(io, messages.docDelivered(safeName));
    } catch (err) {
      logger.error("document delivery failed", { safeName, folder, error: err, stderr: stderrOf(err) });
      if (!(await queueForKindle(entry, err, io, overwrite))) await say(io, documentFailureMessage(err, safeName));
    } finally {
      if (dir !== undefined) {
        const tempDir = dir;
        try {
          await deps.removeDir(tempDir);
        } catch (err) {
          logger.warn("could not remove the document's temp dir", { dir: tempDir, error: err });
        }
      }
    }
  };

  const onDocument = async (doc: IncomingDocument, io: ChatIO): Promise<void> => {
    try {
      const check = validateDocument(doc, config.documentFolders);
      if (!check.ok) {
        logger.info("document rejected", {
          fileUniqueId: doc.file_unique_id,
          reason: check.reason,
          size: doc.file_size,
        });
        await say(
          io,
          check.reason === "too-big" ? messages.tooBig(check.sizeBytes) : messages.unsupportedFormat(formats),
        );
        return;
      }

      const { safeName, extension, folder } = check;
      logger.info("document accepted", {
        fileUniqueId: doc.file_unique_id,
        safeName,
        extension,
        folder,
        size: doc.file_size,
      });
      await say(io, messages.docAck);

      const entry: PendingOverwrite = { fileId: doc.file_id, safeName, folder };
      let exists: boolean;
      try {
        exists = await deps.exists(folder + safeName, target);
      } catch (err) {
        logger.error("document existence check failed", { safeName, folder, error: err, stderr: stderrOf(err) });
        if (!(await queueForKindle(entry, err, io))) await say(io, documentFailureMessage(err, safeName));
        return;
      }

      if (!exists) {
        await deliver(entry, io);
        return;
      }

      // R5.2–R5.4: keep only what is needed to continue, ask, and return without waiting.
      const id = deps.pending.add(entry);
      logger.info("document already on the Kindle; asking", { safeName, folder, id });
      try {
        await io.askOverwrite(messages.alreadyExists(safeName), id);
      } catch (err) {
        // Without the question the owner has no buttons to tap: drop the entry and say so.
        logger.warn("could not send the overwrite question", { id, error: err });
        deps.pending.take(id);
        await say(io, messages.unexpected);
      }
    } catch (err) {
      logger.error("unexpected error handling a document", { error: err });
      await say(io, messages.unexpected);
    }
  };

  const onDecision = async (id: string, action: "replace" | "cancel", io: ChatIO): Promise<void> => {
    try {
      const entry = deps.pending.take(id);
      if (entry === undefined) {
        logger.info("overwrite decision for a request no longer pending", { id, action });
        await say(io, messages.confirmationExpired);
        return;
      }
      logger.info("overwrite decision", { id, action, safeName: entry.safeName });
      if (action === "cancel") {
        await say(io, messages.overwriteCancelled(entry.safeName));
        return;
      }
      await deliver(entry, io, true);
    } catch (err) {
      logger.error("unexpected error handling an overwrite decision", { id, error: err });
      await say(io, messages.unexpected);
    }
  };

  return { onDocument, onDecision };
}
