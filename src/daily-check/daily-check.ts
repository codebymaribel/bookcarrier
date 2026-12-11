import {
  DownloadLaunchError,
  type MetaCheck,
  type Pipeline,
  type Send,
  type UpdateDelivery,
} from "../fanfic/index.js";
import type { FollowedFic, Follows } from "../follows/index.js";
import type { Logger } from "../shared/index.js";
import { messages } from "./messages.js";
import { isDue, latestScheduledAtOrBefore, nextScheduledAfter, type TimeOfDay } from "./schedule.js";
import { type DailyCheckState, type DailyCheckStore, emptyDailyCheckState } from "./state.js";

/** The longest the wake-up timer sleeps: a missed check starts at most this long after the Mac wakes (R3.5). */
export const WAKE_CAP_MS = 15 * 60_000;
/** `setTimeout` takes a signed 32-bit delay. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A `lastCheckAt` this far ahead of the clock is tolerated as skew; more is corrupt state. */
export const FUTURE_SKEW_MS = 60 * 60_000;

export type DailyCheckDeps = {
  follows: Pick<Follows, "list" | "unfollow">;
  pipeline: Pick<Pipeline, "checkMeta" | "deliverUpdate" | "discardQueued">;
  /** The owner notifier (R1.1): the only way the check sends anything. */
  notify: Send;
  store: DailyCheckStore;
  initial: DailyCheckState;
  time: TimeOfDay;
  pauseMs: number;
  /** `deferredRetryMs` (R2.6). */
  retryMs: number;
  logger: Logger;
  now?: () => number;
};

export type DailyCheck = {
  /** Call once polling has started (R3.7): catches up if due, resumes a remaining list, arms the timer. */
  start(): void;
  /** Clears the timers and ends any run for good (shutdown). */
  stop(): void;
  /** Pipeline hook (R6.8): the queue gave up on an update the check started; records the count. */
  onUpdateGaveUp(event: { workId: string; chapters: number }): void;
  /** Pipeline hook (R6.8): a manual delivery of this fic; clears its record. */
  onManualDelivery(workId: string): void;
  /** Epoch ms the armed wake-up timer fires at; `undefined` when none (also while a run is in progress). */
  nextWakeAt(): number | undefined;
  /** Read-only view for the owner's `/status` (feature 7, R5.1): copies values, writes nothing, arms nothing. */
  snapshot(): DailyCheckSnapshot;
};

/** What `/status` shows about the daily check (feature 7, R5.1). */
export type DailyCheckSnapshot = {
  /** When the last check STARTED; absent when none has run yet. */
  lastCheckAt?: number;
  /** A run is in progress right now. */
  running: boolean;
  /** Fics still to check in the current or paused check. */
  remaining: number;
  /** A paused check resumes at this time (only while `remaining > 0`). */
  retryAt?: number;
  /**
   * The next scheduled check: today's scheduled time while a check is due but has not started yet
   * (e.g. postponed by AO3's rate limit), otherwise the next scheduled time after now.
   */
  nextAt: number;
};

/** What one fic's turn decided for the loop. */
type Outcome =
  /** Finished or skipped: it leaves `remaining`. `requested`: it made an AO3 request (a pause follows). */
  | { kind: "done"; requested: boolean }
  /** An interruption: retry at `retryAt`. `keep`: the fic stays first in `remaining`. */
  | { kind: "stop"; retryAt: number; keep: boolean };

export function createDailyCheck(deps: DailyCheckDeps): DailyCheck {
  const { follows, pipeline, store, logger, time, pauseMs, retryMs } = deps;
  const now = deps.now ?? Date.now;

  let state: DailyCheckState = structuredClone(deps.initial);
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt: number | undefined;
  let pauseTimer: ReturnType<typeof setTimeout> | undefined;
  let pauseDone: (() => void) | undefined;
  let running = false;
  let stopped = false;

  // --- serialized state writes -------------------------------------------------------------
  // The in-memory state is changed synchronously; every write takes a snapshot of it and writes
  // run one after the other, so a write never starts from a stale copy.
  let writes: Promise<void> = Promise.resolve();
  function persist(): Promise<void> {
    const snapshot = structuredClone(state);
    writes = writes.then(async () => {
      try {
        await store.write(snapshot);
      } catch (err) {
        logger.error("daily check: could not write the state file", { error: String(err) });
      }
    });
    return writes;
  }

  // --- timers ------------------------------------------------------------------------------
  function clearWake(): void {
    if (wakeTimer !== undefined) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    wakeAt = undefined;
  }

  /** The single wake-up timer: `min(next event − now, WAKE_CAP_MS)`; everything is recomputed on wake. */
  function arm(): void {
    clearWake();
    if (stopped || running) return;
    const t = now();
    let nextEvent = nextScheduledAfter(t, time);
    if (state.remaining.length > 0 && state.retryAt !== undefined) {
      nextEvent = Math.min(nextEvent, state.retryAt);
    }
    const delay = Math.min(Math.max(nextEvent - t, 0), WAKE_CAP_MS, MAX_TIMER_MS);
    wakeAt = t + delay;
    wakeTimer = setTimeout(evaluate, delay);
  }

  function pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      pauseDone = resolve;
      pauseTimer = setTimeout(() => {
        pauseTimer = undefined;
        pauseDone = undefined;
        resolve();
      }, ms);
    });
  }

  // --- the decision "is something due?" ----------------------------------------------------
  /** Reads the wall clock only; starts a run when a check is due or a retry is, else re-arms. */
  function evaluate(): void {
    wakeTimer = undefined;
    wakeAt = undefined;
    if (stopped || running) return;
    const t = now();
    if (isDue(state.lastCheckAt, t, time)) {
      void run();
    } else if (state.remaining.length > 0 && (state.retryAt ?? 0) <= t) {
      void run();
    } else {
      arm();
    }
  }

  // --- the run -----------------------------------------------------------------------------
  /** A new check begins (R3.2, R9.3): stored before the first request (R4.4). */
  async function beginFresh(): Promise<void> {
    const t = now();
    const ids = follows.list().map((f) => f.workId);
    state.lastCheckAt = t;
    state.remaining = ids;
    for (const id of Object.keys(state.gaveUp)) {
      if (!ids.includes(id)) delete state.gaveUp[id]; // no longer followed (R6.8)
    }
    if (ids.length > 0) state.retryAt = t;
    else delete state.retryAt;
    await persist();
  }

  async function finish(workId: string): Promise<void> {
    state.remaining = state.remaining.filter((id) => id !== workId);
    if (state.remaining.length === 0) delete state.retryAt;
    await persist();
  }

  async function run(): Promise<void> {
    running = true;
    clearWake();
    try {
      await loop();
    } catch (err) {
      // A run never throws; an unexpected error is an interruption (a tick must never spin).
      logger.error("daily check: unexpected error, retrying later", { error: String(err) });
      state.retryAt = now() + retryMs;
      await persist();
    } finally {
      running = false;
      if (!stopped) evaluate();
    }
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      if (isDue(state.lastCheckAt, now(), time)) await beginFresh();
      const workId = state.remaining[0];
      if (workId === undefined) return;
      const fic = follows.list().find((f) => f.workId === workId);
      if (fic === undefined) {
        await finish(workId); // unfollowed while waiting (R9.7): no request, no pause
        continue;
      }
      const outcome = await checkOne(fic);
      if (stopped) return;
      if (outcome.kind === "stop") {
        state.retryAt = outcome.retryAt;
        if (!outcome.keep) state.remaining = state.remaining.filter((id) => id !== workId);
        if (state.remaining.length === 0) delete state.retryAt;
        await persist();
        return;
      }
      await finish(workId);
      if (outcome.requested && state.remaining.length > 0 && pauseMs > 0) {
        await pause(pauseMs);
      }
    }
  }

  /** One fic's turn. */
  async function checkOne(fic: FollowedFic): Promise<Outcome> {
    let result: MetaCheck;
    try {
      result = await pipeline.checkMeta({
        workId: fic.workId,
        url: fic.url,
        fallbackTitle: fic.title,
      });
    } catch (err) {
      if (err instanceof DownloadLaunchError) {
        logger.error("daily check: could not launch FanFicFare, skipping the fic", {
          workId: fic.workId,
          error: String(err),
        });
        return { kind: "done", requested: false };
      }
      logger.error("daily check: unexpected error, retrying later", {
        workId: fic.workId,
        error: String(err),
      });
      return { kind: "stop", retryAt: now() + retryMs, keep: true };
    }
    if (stopped) return { kind: "done", requested: false };
    return decide(fic, result);
  }

  /** The owner notice; a send failure is logged and ignored (the state change already happened). */
  async function tell(text: string): Promise<void> {
    try {
      await deps.notify(text);
    } catch (err) {
      logger.warn("daily check: could not send a message to the owner", { error: String(err) });
    }
  }

  /**
   * Removes the follow (R7.1, R8.1) and tells the owner. `gone` also clears the queue item and its
   * spool files (R8.3). The check's own state for the fic goes before the message is sent.
   */
  async function unfollowAndTell(fic: FollowedFic, why: "complete" | "gone"): Promise<Outcome> {
    const done: Outcome = { kind: "done", requested: true };
    let result: Awaited<ReturnType<Follows["unfollow"]>>;
    try {
      result = await follows.unfollow(fic.workId);
    } catch (err) {
      logger.error("daily check: could not remove the follow, skipping the fic", {
        workId: fic.workId,
        error: String(err),
      });
      return done;
    }
    if (result.kind !== "unfollowed") return done;
    if (why === "gone") {
      try {
        await pipeline.discardQueued({ workId: fic.workId, url: fic.url });
      } catch (err) {
        logger.error("daily check: could not clear the queue item of a deleted work", {
          workId: fic.workId,
          error: String(err),
        });
      }
    }
    delete state.gaveUp[fic.workId];
    await finish(fic.workId);
    await tell(
      why === "gone" ? messages.noLongerOnAo3(result.title) : messages.completeUnfollowed(result.title),
    );
    return done;
  }

  /** R5.6, R5.8, R6, R7: what a fic's metadata means. */
  async function decideMeta(fic: FollowedFic, chapters: number, completed: boolean): Promise<Outcome> {
    const done: Outcome = { kind: "done", requested: true };
    const stored = fic.chapters;
    if (completed && chapters <= stored) return unfollowAndTell(fic, "complete"); // R7.1
    if (chapters === stored) return done; // R5.6
    const record = state.gaveUp[fic.workId];
    if (record !== undefined) {
      const blocked = chapters > stored ? chapters <= record : chapters === record; // R6.8
      if (blocked) {
        logger.info("daily check: the queue gave up on this count, not trying again", {
          workId: fic.workId,
          chapters,
        });
        return done;
      }
      delete state.gaveUp[fic.workId];
      await persist();
    }
    const replaces = chapters < stored ? fic.remoteFile : undefined; // R5.8
    const delivery = await pipeline.deliverUpdate(
      {
        workId: fic.workId,
        url: fic.url,
        fromChapters: stored,
        toChapters: chapters,
        ...(replaces !== undefined ? { replaces } : {}),
      },
      deps.notify,
    );
    return afterDelivery(fic, delivery);
  }

  function afterDelivery(fic: FollowedFic, delivery: UpdateDelivery): Outcome {
    switch (delivery.kind) {
      case "delivered":
        return { kind: "done", requested: true };
      case "failed":
        logger.error("daily check: the update could not be delivered", {
          workId: fic.workId,
          detail: delivery.detail,
        });
        return { kind: "done", requested: true };
      case "in-queue":
        return { kind: "done", requested: false };
      case "queued":
        if (delivery.ao3Unreachable) {
          // R6.5: the fic is the queue's from now on; the rest waits for the retry.
          logger.warn("daily check interrupted", { workId: fic.workId, failure: "ao3-unreachable" });
          return { kind: "stop", retryAt: now() + retryMs, keep: false };
        }
        return { kind: "done", requested: true };
      case "cooling-down":
        logger.info("daily check: AO3 is cooling down, postponed", { until: delivery.until });
        return { kind: "stop", retryAt: Math.max(delivery.until, now() + retryMs), keep: true };
    }
  }

  async function decide(fic: FollowedFic, result: MetaCheck): Promise<Outcome> {
    switch (result.kind) {
      case "in-queue":
        logger.info("daily check: fic has a queue item, skipped", { workId: fic.workId });
        return { kind: "done", requested: false };
      case "cooling-down":
        logger.info("daily check: AO3 is cooling down, postponed", { until: result.until });
        return { kind: "stop", retryAt: Math.max(result.until, now() + retryMs), keep: true };
      case "failed":
        if (result.failure === "rate-limited" || result.failure === "network") {
          logger.warn("daily check interrupted", {
            workId: fic.workId,
            failure: result.failure,
            detail: result.detail,
          });
          return { kind: "stop", retryAt: now() + retryMs, keep: true };
        }
        logger.warn("daily check: could not read the fic, skipped", {
          workId: fic.workId,
          failure: result.failure,
          detail: result.detail,
        });
        return { kind: "done", requested: true };
      case "unusable":
        logger.warn("daily check: unusable metadata, fic left unchanged", {
          workId: fic.workId,
          reason: result.reason,
        });
        return { kind: "done", requested: true };
      case "gone":
        return unfollowAndTell(fic, "gone");
      case "meta":
        return decideMeta(fic, result.meta.chapters, result.meta.status === "completed");
    }
  }

  return {
    snapshot() {
      const t = now();
      const snap: DailyCheckSnapshot = {
        running,
        remaining: state.remaining.length,
        nextAt: isDue(state.lastCheckAt, t, time) ? latestScheduledAtOrBefore(t, time) : nextScheduledAfter(t, time),
      };
      if (state.lastCheckAt !== undefined) snap.lastCheckAt = state.lastCheckAt;
      if (state.remaining.length > 0 && state.retryAt !== undefined) snap.retryAt = state.retryAt;
      return snap;
    },
    start() {
      if (stopped) return;
      const last = state.lastCheckAt;
      if (last !== undefined && last > now() + FUTURE_SKEW_MS) {
        // A far-future value would silence the check until then: treat it as no state at all.
        logger.warn("daily check: lastCheckAt is in the future, ignoring the state", { lastCheckAt: last });
        state = emptyDailyCheckState();
      }
      evaluate();
    },
    stop() {
      stopped = true;
      clearWake();
      if (pauseTimer !== undefined) clearTimeout(pauseTimer);
      pauseTimer = undefined;
      pauseDone?.();
      pauseDone = undefined;
    },
    onUpdateGaveUp({ workId, chapters }) {
      state.gaveUp[workId] = chapters;
      void persist();
    },
    onManualDelivery(workId) {
      if (!(workId in state.gaveUp)) return;
      delete state.gaveUp[workId];
      void persist();
    },
    nextWakeAt: () => wakeAt,
  };
}
