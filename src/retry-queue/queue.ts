import { randomUUID } from "node:crypto";
import type { FicMeta } from "../fanfic/index.js";
import type { QueueItem, Stage, StateStore } from "./state.js";

const MINUTE = 60_000;

/** Default backoff ladder: 1, 2, 4, 8, 15 minutes (cumulative 1, 3, 7, 15, 30). */
export const DEFAULT_BACKOFF_MS: readonly number[] = [1, 2, 4, 8, 15].map((m) => m * MINUTE);

/** Default give-up window, measured from the first enqueue: 30 minutes. */
export const DEFAULT_GIVE_UP_AFTER_MS = 30 * MINUTE;

const HOUR = 60 * MINUTE;

/** Rate-limit deferral: a deferred item is retried this long after each failure (S3): 2 hours. */
export const DEFAULT_DEFERRED_RETRY_MS = 2 * HOUR;

/** Rate-limit deferral: no deferred attempt is scheduled past this, from the first enqueue (S4). */
export const DEFAULT_DEFERRED_GIVE_UP_AFTER_MS = 24 * HOUR;

/** Kindle wait: an upload-stage item past the ladder is retried this often, with no limit (S2). */
export const DEFAULT_KINDLE_RETRY_MS = 30 * MINUTE;

/**
 * Delay before the next attempt after `attempts` failed retries: step `attempts` of the ladder.
 * `undefined` past the last step, which means "give up": the ladder ends exactly at the edge of the
 * window, so there is no ceiling to repeat.
 */
export function backoffFor(
  attempts: number,
  ladder: readonly number[] = DEFAULT_BACKOFF_MS,
): number | undefined {
  return ladder[attempts];
}

/** True once more than the window has passed since the item was first enqueued (R4.1). */
export function shouldGiveUp(
  item: Pick<QueueItem, "firstQueuedAt">,
  now: number,
  giveUpAfterMs: number = DEFAULT_GIVE_UP_AFTER_MS,
): boolean {
  return now - item.firstQueuedAt > giveUpAfterMs;
}

export type EnqueueInput = {
  /** Reuse the request's id (its spool directory already has that name); generated otherwise. */
  id?: string;
  url: string;
  stage: Stage;
  epubPath?: string;
  title?: string;
  /** Chapter metadata of the downloaded fic, for an upload-stage item (R2.5). */
  meta?: FicMeta;
  /** The failure that caused the enqueue. */
  error: string;
  /** Enqueue straight into the deferred state, first attempt at this epoch ms (cooldown, S6). */
  deferredUntil?: number;
  /** Daily-check update (feature 6): see {@link QueueItem}. */
  updateFrom?: number;
  updateTo?: number;
  replaces?: string;
  /** Queued document (kindle-wait-queue S4): see {@link QueueItem}. */
  kind?: "document";
  remoteFolder?: string;
  fileName?: string;
  /** The owner already approved overwriting a same-name file (S4): see {@link QueueItem}. */
  overwrite?: true;
  /** A newer copy replacing one already waiting for the Kindle (S7): inherits the wait, so the owner is not told twice. */
  waitingForKindle?: true;
};

export type FailureOptions = {
  /** The failure was AO3's rate limit: at the end of the ladder the item is deferred, not dropped. */
  rateLimited?: boolean;
};

/**
 * `giveUp`: the item was removed. `deferred`: it has JUST entered the deferred state (the owner is
 * told once, S5); a deferred item that fails again reports `deferred: false`. `waitingForKindle`:
 * likewise, it has JUST started waiting for the Kindle (kindle-wait-queue S3).
 */
export type FailureOutcome = {
  giveUp: boolean;
  deferred: boolean;
  waitingForKindle: boolean;
  item: QueueItem;
};

export type Queue = {
  /** Snapshot of the pending items. */
  items(): readonly QueueItem[];
  enqueue(input: EnqueueInput): Promise<QueueItem>;
  promoteToUpload(id: string, epubPath: string, title: string, meta?: FicMeta): Promise<QueueItem>;
  recordFailure(id: string, error: string, options?: FailureOptions): Promise<FailureOutcome>;
  remove(id: string): Promise<void>;
  /** S5: the owner was asked Replace / Keep; the scheduler skips the item until it is answered or removed. No-op for an unknown id. */
  markAwaitingDecision(id: string): Promise<void>;
  /** S4, S5: the owner approved overwriting: sets `overwrite` and clears `awaitingDecision`. No-op for an unknown id. */
  approveOverwrite(id: string): Promise<void>;
  /** While any item is deferred (AO3 cooling down): the earliest deferred next attempt (S6). */
  cooldownUntil(): number | undefined;
};

export type QueueOptions = {
  store: StateStore;
  /** Items restored from disk at startup (R2.3). */
  initial: readonly QueueItem[];
  backoffMs?: readonly number[];
  giveUpAfterMs?: number;
  deferredRetryMs?: number;
  deferredGiveUpAfterMs?: number;
  kindleRetryMs?: number;
  /** Called after every change, once it is persisted: the scheduler re-arms its timer here. */
  onChange?: () => void;
  now?: () => number;
  newId?: () => string;
};

/**
 * The in-memory queue, persisted on every change.
 *
 * Every mutation updates memory, then writes the whole state through the store (atomic and
 * serialized) and only then resolves and calls `onChange` (R2.1). If the write fails the mutation
 * rejects; memory keeps the change, so the next successful write persists it.
 */
export function createQueue(options: QueueOptions): Queue {
  const {
    store,
    backoffMs = DEFAULT_BACKOFF_MS,
    giveUpAfterMs = DEFAULT_GIVE_UP_AFTER_MS,
    deferredRetryMs = DEFAULT_DEFERRED_RETRY_MS,
    deferredGiveUpAfterMs = DEFAULT_DEFERRED_GIVE_UP_AFTER_MS,
    kindleRetryMs = DEFAULT_KINDLE_RETRY_MS,
    onChange = () => {},
    now = Date.now,
    newId = randomUUID,
  } = options;
  let items: QueueItem[] = options.initial.map((item) => ({ ...item }));

  const commit = async (): Promise<void> => {
    await store.write({ version: 1, items: items.map((item) => ({ ...item })) });
    onChange();
  };

  const find = (id: string): QueueItem => {
    const item = items.find((i) => i.id === id);
    if (item === undefined) throw new Error(`unknown queue item: ${id}`);
    return item;
  };

  const replace = (next: QueueItem): void => {
    items = items.map((i) => (i.id === next.id ? next : i));
  };

  return {
    items: () => items.map((item) => ({ ...item })),

    async enqueue(input) {
      const at = now();
      const item: QueueItem = {
        id: input.id ?? newId(),
        url: input.url,
        stage: input.stage,
        ...(input.epubPath !== undefined && { epubPath: input.epubPath }),
        ...(input.title !== undefined && { title: input.title }),
        ...(input.meta !== undefined && { meta: input.meta }),
        ...(input.updateFrom !== undefined && { updateFrom: input.updateFrom }),
        ...(input.updateTo !== undefined && { updateTo: input.updateTo }),
        ...(input.replaces !== undefined && { replaces: input.replaces }),
        ...(input.kind !== undefined && { kind: input.kind }),
        ...(input.remoteFolder !== undefined && { remoteFolder: input.remoteFolder }),
        ...(input.fileName !== undefined && { fileName: input.fileName }),
        ...(input.overwrite === true && { overwrite: true as const }),
        ...(input.waitingForKindle === true && { waitingForKindle: true as const }),
        attempts: 0,
        firstQueuedAt: at,
        nextAttemptAt: input.deferredUntil ?? at + (backoffFor(0, backoffMs) ?? 0),
        lastError: input.error,
        ...(input.deferredUntil !== undefined && { deferred: true }),
      };
      items = [...items, item];
      await commit();
      return { ...item };
    },

    async promoteToUpload(id, epubPath, title, meta) {
      // The book is in hand: AO3 is no longer involved, so the rate-limit deferral ends here and the
      // item follows the Kindle wait (kindle-wait-queue T4; supersedes ao3-rate-limit-deferral L3).
      const { deferred: _deferred, ...current } = find(id);
      const next: QueueItem = {
        ...current,
        stage: "upload",
        epubPath,
        title,
        ...(meta !== undefined && { meta }),
      };
      replace(next);
      await commit();
      return { ...next };
    },

    async recordFailure(id, error, options = {}) {
      const at = now();
      const current = find(id);
      const attempts = current.attempts + 1;
      const deferredAttempt = at + deferredRetryMs;
      const deferralFits = deferredAttempt - current.firstQueuedAt <= deferredGiveUpAfterMs;

      let nextAttemptAt: number;
      let giveUp: boolean;
      let deferred = false;
      let waitingForKindle = false;
      const inHand = current.stage === "upload";
      if (current.deferred === true && !inHand) {
        // Already deferred: every transient failure waits the deferred delay, up to the limit (S4).
        nextAttemptAt = deferredAttempt;
        giveUp = !deferralFits;
      } else if (current.waitingForKindle === true) {
        nextAttemptAt = at + kindleRetryMs;
        giveUp = false;
      } else {
        const delay = backoffFor(attempts, backoffMs);
        const exhausted = delay === undefined || shouldGiveUp(current, at, giveUpAfterMs);
        if (exhausted && options.rateLimited === true && deferralFits) {
          // The ladder ran out while AO3 still rate-limits: keep it for later (S1, S3).
          nextAttemptAt = deferredAttempt;
          giveUp = false;
          deferred = true;
        } else if (exhausted && inHand) {
          // The book is in hand and only the Kindle is missing: keep waiting, no limit (S1, S2).
          nextAttemptAt = at + kindleRetryMs;
          giveUp = false;
          waitingForKindle = true;
        } else {
          nextAttemptAt = at + (delay ?? 0);
          giveUp = exhausted;
        }
      }

      const { deferred: wasDeferred, ...base } = current;
      const next: QueueItem = {
        ...base,
        attempts,
        lastError: error,
        nextAttemptAt,
        // An upload never stays deferred (T4): an old file's flag is dropped on its next failure.
        ...((deferred || (wasDeferred === true && !inHand)) && { deferred: true }),
        ...(waitingForKindle && { waitingForKindle: true as const }),
      };
      if (giveUp) items = items.filter((i) => i.id !== id);
      else replace(next);
      await commit();
      return { giveUp, deferred, waitingForKindle, item: { ...next } };
    },

    async remove(id) {
      if (!items.some((i) => i.id === id)) return;
      items = items.filter((i) => i.id !== id);
      await commit();
    },

    async markAwaitingDecision(id) {
      const current = items.find((i) => i.id === id);
      if (current === undefined) return;
      replace({ ...current, awaitingDecision: true });
      await commit();
    },

    async approveOverwrite(id) {
      const current = items.find((i) => i.id === id);
      if (current === undefined) return;
      const { awaitingDecision: _answered, ...rest } = current;
      replace({ ...rest, overwrite: true });
      await commit();
    },

    cooldownUntil() {
      // Only downloads wait on AO3; an upload carrying an old deferred flag does not (T4).
      const times = items
        .filter((i) => i.deferred === true && i.stage === "download")
        .map((i) => i.nextAttemptAt);
      return times.length === 0 ? undefined : Math.min(...times);
    },
  };
}
