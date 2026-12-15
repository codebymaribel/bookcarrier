import { randomUUID } from "node:crypto";
import {
  createDailyCheck,
  type DailyCheck,
  emptyDailyCheckState,
  parseDailyCheckState,
  parseTimeOfDay,
} from "../daily-check/index.js";
import {
  createPipeline,
  downloadEpub,
  fetchFicMeta,
  type Pipeline,
  type PipelineDeps,
  type Send,
} from "../fanfic/index.js";
import {
  createFollows,
  emptyFollowsState,
  type Follows,
  followsMessages,
  parseFollowsState,
} from "../follows/index.js";
import { createJsonFileStore, type Logger, type ResolvedConfig } from "../shared/index.js";
import {
  createQueue,
  createScheduler,
  createSpool,
  createStateStore,
  messages,
  type Queue,
  type Scheduler,
} from "../retry-queue/index.js";
import { removeFromKindle, uploadToKindle } from "../kindle/index.js";

export type Daemon = {
  queue: Queue;
  /** Feature 5: the followed fics, shared by the pipeline and the bot's Follow / Unfollow buttons. */
  follows: Follows;
  pipeline: Pipeline;
  scheduler: Scheduler;
  /** Feature 6: the daily update check; `undefined` when `dailyCheckTime` is invalid (R2.2). */
  dailyCheck: DailyCheck | undefined;
  /** Arms the retry timer, starts the daily check and sends the startup notices. Call it once the bot can send messages. */
  start(): void;
  /** Cancels the retry timer and the daily check's timers (shutdown). */
  stop(): void;
};

export type DaemonOptions = {
  logger: Logger;
  /** How retries and startup notices reach the owner. */
  notify: Send;
  download?: PipelineDeps["download"];
  upload?: PipelineDeps["upload"];
  /** Feature 6: the metadata-only FanFicFare run; defaults to the real one. */
  fetchMeta?: NonNullable<PipelineDeps["fetchMeta"]>;
  /** Feature 6, R5.8: deletes a replaced file from the Kindle; defaults to the real one. */
  removeFromKindle?: NonNullable<PipelineDeps["removeFromKindle"]>;
};

/**
 * Wires the retry queue at startup (T9):
 * 1. reads the persisted state: missing → empty (R2.4); corrupt → empty, moved aside, owner told
 *    once `start()` runs (R2.5);
 *    The follows file is read the same way (feature 5, R5.2): corrupt → empty, moved aside, error
 *    logged naming the backup, owner told once `start()` runs;
 * 2. reconciles the spool, deleting EPUBs no restored item references (R5.3);
 * 3. builds the queue, the pipeline and the scheduler, with every queue change re-arming the timer.
 *
 * Nothing runs until `start()`: it arms the timer from the restored items, so an item that came due
 * while the daemon was down is retried at once (R2.3).
 */
export async function createDaemon(config: ResolvedConfig, options: DaemonOptions): Promise<Daemon> {
  const { logger, notify } = options;
  // R2.2: an invalid dailyCheckTime is a warning, never a reason not to start.
  for (const warning of config.configWarnings) logger.warn(warning);
  const store = createStateStore(config.queuePath);
  const { state, corruptBackup } = await store.read();
  if (corruptBackup !== undefined) {
    logger.error("the queue file was unreadable; starting with an empty queue", { corruptBackup });
  }

  const followsStore = createJsonFileStore(config.followsPath, parseFollowsState, emptyFollowsState);
  const { state: followsState, corruptBackup: followsCorruptBackup } = await followsStore.read();
  if (followsCorruptBackup !== undefined) {
    logger.error("the follows file was unreadable; starting with no followed fics", {
      corruptBackup: followsCorruptBackup,
    });
  }
  const follows = createFollows(followsStore, followsState);

  // Feature 6: no check (and no state file access) when the time is invalid. A corrupt state is
  // only logged: the owner is not messaged (R4.2, criterion 20).
  const dailyCheckStore =
    config.dailyCheckTime === undefined
      ? undefined
      : createJsonFileStore(config.dailyCheckStatePath, parseDailyCheckState, emptyDailyCheckState);
  const dailyCheckRead = await dailyCheckStore?.read();
  if (dailyCheckRead?.corruptBackup !== undefined) {
    logger.error("the daily check state file was unreadable; starting as if no check had run", {
      corruptBackup: dailyCheckRead.corruptBackup,
    });
  }

  const spool = createSpool(config.spoolDir);
  const removed = await spool.reconcile(state.items);
  if (removed.length > 0) logger.info("removed orphan entries from the spool", { removed });

  let scheduler: Scheduler | undefined;
  let dailyCheck: DailyCheck | undefined;
  const queue = createQueue({
    store,
    initial: state.items,
    backoffMs: config.retryBackoffMinutes.map((m) => m * 60_000),
    giveUpAfterMs: config.giveUpAfterMs,
    deferredRetryMs: config.deferredRetryMs,
    deferredGiveUpAfterMs: config.deferredGiveUpAfterMs,
    kindleRetryMs: config.kindleRetryMs,
    onChange: () => scheduler?.reschedule(),
  });

  const pipeline = createPipeline(config, {
    download: options.download ?? downloadEpub,
    upload: options.upload ?? uploadToKindle,
    spool,
    queue,
    newId: randomUUID,
    logger,
    follows,
    fetchMeta: options.fetchMeta ?? fetchFicMeta,
    removeFromKindle: options.removeFromKindle ?? removeFromKindle,
    updates: {
      gaveUp: (event) => dailyCheck?.onUpdateGaveUp(event),
      deliveredManually: (workId) => dailyCheck?.onManualDelivery(workId),
    },
  });

  if (config.dailyCheckTime !== undefined && dailyCheckStore !== undefined && dailyCheckRead !== undefined) {
    dailyCheck = createDailyCheck({
      follows,
      pipeline,
      notify,
      store: dailyCheckStore,
      initial: dailyCheckRead.state,
      time: parseTimeOfDay(config.dailyCheckTime),
      pauseMs: config.dailyCheckPauseMs,
      retryMs: config.deferredRetryMs,
      logger,
    });
  }
  const check = dailyCheck;

  scheduler = createScheduler({
    items: () => queue.items(),
    process: (due) => pipeline.processDue(due, notify),
    logger,
  });
  const timer = scheduler;

  return {
    queue,
    follows,
    pipeline,
    scheduler: timer,
    dailyCheck: check,
    start() {
      logger.info("retry queue restored", { items: state.items.length });
      if (corruptBackup !== undefined) {
        notify(messages.queueFileCorrupt(corruptBackup)).catch((err: unknown) => {
          logger.warn("could not send a Telegram message", { error: err });
        });
      }
      if (followsCorruptBackup !== undefined) {
        notify(followsMessages.followsFileCorrupt(followsCorruptBackup)).catch((err: unknown) => {
          logger.warn("could not send a Telegram message", { error: err });
        });
      }
      timer.reschedule();
      if (check === undefined) logger.info("daily check disabled (dailyCheckTime is not valid)");
      check?.start();
    },
    stop: () => {
      timer.stop();
      check?.stop();
    },
  };
}

/** The part of grammY's `Bot` that polling needs (injectable for tests). */
export type Poller = {
  start(options?: { onStart?: (info: { username: string }) => void }): Promise<void>;
};

/**
 * Long-polls until the bot stops, arming the retry timer once polling has started (so the bot can
 * notify) and ALWAYS cancelling it afterwards. Without the `finally`, a polling failure (a 401, or a
 * 409 when another instance polls the same bot) would leave the retry timer holding the event loop:
 * the process would never exit with code 1 and the supervisor would never relaunch it (R7.1).
 */
export async function pollUntilStopped(
  bot: Poller,
  daemon: Pick<Daemon, "start" | "stop">,
  logger: Logger,
): Promise<void> {
  try {
    await bot.start({
      onStart: (info) => {
        logger.info("bot started, long polling", { username: info.username });
        daemon.start();
      },
    });
  } finally {
    daemon.stop();
  }
}
