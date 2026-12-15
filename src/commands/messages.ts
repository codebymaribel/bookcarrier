/**
 * Every text of the `/list`, `/drop` and `/status` commands, in one place. Plain text on purpose (no
 * parse_mode), so a title with `_`, `*` or `[` can never break the message.
 */
export const messages = {
  /** R3.1 */
  followingHeader: (count: number) => `Following (${count})`,
  /** R3.2 */
  followedLine: (title: string, author: string, chapters: number) =>
    `• ${title} — ${author}, ${plural(chapters, "chapter")}`,
  /** R3.4, R4.2 */
  notFollowingAny: "You're not following any fic.",
  /** R3.1 */
  queueHeader: (count: number) => `Retry queue (${count})`,
  /** R3.3 */
  queueLine: (name: string, stage: "download" | "upload", deferred: boolean, nextTry: string) =>
    `• ${name} — ${stage === "download" ? "waiting to download" : "waiting to send to the Kindle"}` +
    `${deferred ? " (AO3 rate limit)" : ""}, next try ${nextTry}`,
  /** Kindle wait queue, S5: a queued document whose name is on the Kindle, waiting for Replace / Keep. */
  queueAwaitingAnswer: (name: string) => `• ${name} — waiting for your answer: Replace or keep the copy on the Kindle`,
  /** R3.4 */
  queueEmpty: "The retry queue is empty.",
  /** R4.1 */
  dropIntro: "Tap a fic to stop following it:",
  /** R4.1, later pages of a long list. */
  dropMore: "More:",
  /** R5.1 */
  statusFollowing: (count: number) => `Following: ${plural(count, "fic")}`,
  statusQueue: (download: number, send: number) => `Retry queue: ${download} to download · ${send} to send`,
  statusRateLimit: (until: string) => `AO3 rate limit: waiting until ${until}`,
  statusLastCheck: (when: string | undefined) => `Last daily check: ${when ?? "none yet"}`,
  statusNextCheck: (when: string) => `Next daily check: ${when}`,
  statusRunning: (left: number) => `Daily check: running, ${plural(left, "fic")} left`,
  statusPaused: (until: string, left: number) => `Daily check: paused until ${until}, ${plural(left, "fic")} left`,
  statusCheckOff: "Daily check: off (dailyCheckTime is not valid)",
  /** R2.5: the command menu. */
  menu: [
    { command: "list", description: "Followed fics and the retry queue" },
    { command: "drop", description: "Stop following a fic" },
    { command: "status", description: "Queue and daily check summary" },
  ],
} as const;

/** `1` → `"1 fic"`, `3` → `"3 fics"`. */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
