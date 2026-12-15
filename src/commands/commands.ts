import type { DailyCheck } from "../daily-check/index.js";
import type { FollowedFic, Follows } from "../follows/index.js";
import type { Queue } from "../retry-queue/index.js";
import { formatWhen, splitMessages, truncate } from "./format.js";
import { messages } from "./messages.js";

/** A margin under Telegram's 4096-character message limit (R3.5). */
export const MESSAGE_LIMIT = 4000;
/** Buttons per `/drop` message: a conservative cap under Telegram's inline-keyboard limit (design). */
export const DROP_PAGE_SIZE = 50;
/** Longest `/drop` button label. */
export const DROP_LABEL_MAX = 60;

export type CommandsDeps = {
  follows: Pick<Follows, "list">;
  queue: Pick<Queue, "items" | "cooldownUntil">;
  /** Absent when feature 6 disabled the check (invalid `dailyCheckTime`). */
  dailyCheck?: Pick<DailyCheck, "snapshot">;
  now?: () => number;
  /** Tests only; production uses the process time zone, i.e. the Mac's (R2.6). */
  timeZone?: string;
};

/** One `/drop` message: its text and its buttons (none when nothing is followed). */
export type DropPage = { text: string; buttons: { label: string; workId: string }[] };

export type Commands = {
  /** `/list` (R3): one or more plain-text messages. */
  list(): string[];
  /** `/drop` (R4.1, R4.2): one page per message. */
  drop(): DropPage[];
  /** `/status` (R5): one message. */
  status(): string;
};

/**
 * The three owner commands. They only read in-memory snapshots (R2.4, R3.6, R5.2): no AO3, no
 * Kindle, no file writes. Unfollowing a dropped fic is done by `telegram` through `Follows.unfollow`.
 */
export function createCommands(deps: CommandsDeps): Commands {
  const now = deps.now ?? Date.now;
  const when = (at: number) => formatWhen(at, now(), deps.timeZone);

  /** Followed fics, oldest follow first (R3.2); `/drop` uses the same order (R4.1). */
  const followed = (): FollowedFic[] => [...deps.follows.list()].sort((a, b) => a.followedAt - b.followedAt);

  return {
    list() {
      const fics = followed();
      const items = deps.queue.items();
      const lines = [
        messages.followingHeader(fics.length),
        ...(fics.length === 0
          ? [messages.notFollowingAny]
          : fics.map((f) => messages.followedLine(f.title, f.author, f.chapters))),
        "",
        messages.queueHeader(items.length),
        ...(items.length === 0
          ? [messages.queueEmpty]
          : items.map((i) =>
              i.awaitingDecision === true
                ? messages.queueAwaitingAnswer(i.title ?? i.url)
                : messages.queueLine(i.title ?? i.url, i.stage, i.deferred === true, when(i.nextAttemptAt)),
            )),
      ];
      return splitMessages(lines, MESSAGE_LIMIT);
    },

    drop() {
      const fics = followed();
      if (fics.length === 0) return [{ text: messages.notFollowingAny, buttons: [] }];
      const pages: DropPage[] = [];
      for (let i = 0; i < fics.length; i += DROP_PAGE_SIZE) {
        pages.push({
          text: i === 0 ? messages.dropIntro : messages.dropMore,
          buttons: fics
            .slice(i, i + DROP_PAGE_SIZE)
            .map((f) => ({ label: truncate(f.title, DROP_LABEL_MAX), workId: f.workId })),
        });
      }
      return pages;
    },

    status() {
      const items = deps.queue.items();
      const download = items.filter((i) => i.stage === "download").length;
      const lines = [
        messages.statusFollowing(deps.follows.list().length),
        messages.statusQueue(download, items.length - download),
      ];
      const cooldown = deps.queue.cooldownUntil();
      if (cooldown !== undefined) lines.push(messages.statusRateLimit(when(cooldown)));
      if (deps.dailyCheck === undefined) {
        lines.push(messages.statusCheckOff);
        return lines.join("\n");
      }
      const snap = deps.dailyCheck.snapshot();
      lines.push(messages.statusLastCheck(snap.lastCheckAt === undefined ? undefined : when(snap.lastCheckAt)));
      if (snap.running) lines.push(messages.statusRunning(snap.remaining));
      else if (snap.remaining > 0 && snap.retryAt !== undefined)
        lines.push(messages.statusPaused(when(snap.retryAt), snap.remaining));
      else lines.push(messages.statusNextCheck(when(snap.nextAt)));
      return lines.join("\n");
    },
  };
}
