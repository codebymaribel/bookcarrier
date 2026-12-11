# Tasks — Feature 7: `/list`, `/drop`, `/status`

Each task ships with its test (Vitest). See [design.md](./design.md) and [requirements.md](./requirements.md); findings in [research.md](./research.md).

Prerequisites:

- Feature 6 is merged into `main` (`7cf62ca`); branch `feature/07-list-drop-status`.
- Tests are colocated as `src/<ctx>/x.test.ts`; cross-context imports go through `index.ts` (DDD layout). `src/commands` imports `follows`, `retry-queue`, `daily-check` and `shared` only through their `index.ts`, and never grammY.
- **No test touches Telegram, AO3 or the Kindle**: bot tests use the fake API transport of `src/telegram/bot.follow.test.ts`; fixed `now` and an explicit `timeZone` for every time shown. Scratch dirs come from `mkdtemp` and are removed in teardown.
- Tasks marked **Shared code** change code that existing features also use: each carries a regression-guard bullet ("every existing test in `<file>` passes unchanged"). Each task is one unit of behavior, sized for a commit of about 400 lines at most (code plus tests).

The order follows the dependencies: pure helpers first, then the daily-check read accessor, then the three commands, then the Telegram wiring, the end-to-end tests and the docs last.

## Tasks

- [x] **T1 — `src/commands/format.ts`: `formatWhen`, `splitMessages`, `truncate`** (test `src/commands/format.test.ts`). New context, with its `index.ts`.
  - Test: with `timeZone` `America/Argentina/Buenos_Aires` and a fixed `now`: same day → `today 14:30`; next day → `tomorrow 02:00`; previous day → `yesterday 09:00`; further → `Dec 14, 09:00`; the day boundary is decided in the given zone, not in UTC (R2.6, criterion 14).
  - Test: `splitMessages` keeps every line whole, keeps the order, and no message exceeds the limit; one line exactly at the limit fits; a single line over the limit is truncated with `…` (R3.5, criterion 4).
  - Test: `truncate("abc", 60)` is unchanged; a 61-character title becomes 59 characters + `…`.

- [x] **T2 — `src/daily-check/daily-check.ts`: `snapshot()`** (test `src/daily-check/daily-check.test.ts`). **Shared code** (addition only); `DailyCheckSnapshot` exported through `src/daily-check/index.ts`.
  - Test: before any check → no `lastCheckAt`, `running` false, `remaining` 0, `nextAt` the next scheduled time (R5.1, criterion 10).
  - Test: during a run (a `checkMeta` that does not resolve yet) → `running` true and `remaining` the fics left (criterion 10).
  - Test: a run interrupted by a 429 → `running` false, `retryAt` set, `remaining` > 0.
  - Test: after a finished run → `lastCheckAt` the start time, `remaining` 0, `nextAt` tomorrow's time.
  - Test: `snapshot()` writes nothing to the store and arms no timer.
  - Test: **every existing test in `src/daily-check/daily-check.test.ts` passes unchanged**.

- [x] **T3 — `src/commands/commands.ts`: `list()`** (test `src/commands/commands.test.ts`). Messages in `src/commands/messages.ts`.
  - Test: 2 followed fics (out of `followedAt` order in the input) and 1 download-stage item → "Following (2)" with `• Title — Author, 12 chapters` sorted oldest first, then "Retry queue (1)" with the work URL and `waiting to download`, and its next try time (R3.1–R3.3, criterion 2).
  - Test: an upload-stage item shows its title and `waiting to send to the Kindle`; a deferred item adds `(AO3 rate limit)` (R3.3).
  - Test: nothing followed and an empty queue → "You're not following any fic." and "The retry queue is empty." (R3.4, criterion 3).
  - Test: 120 followed fics with long titles → several messages, each ≤ 4096 characters, no fic line split (R3.5, criterion 4).
  - Test: `list()` calls no write method of its fakes (R3.6).

- [x] **T4 — `commands.status()`** (test `src/commands/commands.test.ts`).
  - Test: 3 followed, 1 download + 2 upload items, `cooldownUntil` defined → `Following: 3 fics`, `Retry queue: 1 to download · 2 to send`, `AO3 rate limit: waiting until <time>` (R5.1, criteria 9, 15).
  - Test: 1 followed → `Following: 1 fic`; none → `Following: 0 fics`; no cooldown → no rate-limit line (criterion 15).
  - Test: the four daily-check cases from `snapshot()`: none yet + `Next daily check: …`; running → `Daily check: running, N fics left`; paused → `Daily check: paused until <time>, N fics left`; no `dailyCheck` → `Daily check: off (dailyCheckTime is not valid)` (R5.1, criterion 10).
  - Test: `status()` calls no write method of its fakes (R5.2).

- [x] **T5 — `commands.drop()`** (test `src/commands/commands.test.ts`).
  - Test: 3 followed → one page, text "Tap a fic to stop following it:", 3 buttons with `workId` and the title as label, in `/list` order (R4.1, criterion 5).
  - Test: nothing followed → one page "You're not following any fic." with no buttons (R4.2, criterion 7).
  - Test: 120 followed → pages of at most 50 buttons; later pages say "More:"; a 61-character title is truncated with `…`.

- [x] **T6 — `src/telegram/bot.ts`: `/list`, `/drop`, `/status` handlers** (test `src/telegram/bot.commands.test.ts`). **Shared code**: every text now passes through the command handlers first.
  - First, pin grammY's behavior with tests before relying on it: `/list@<this bot's username>` runs the command; `/list@otherbot` does not; `/status extra words` runs `/status` (R2.1, R2.2, criterion 11).
  - Test: `/list` sends each string of `commands.list()` as its own message, in order; `/status` sends one; `/drop` sends each page with an inline keyboard of one `dr:<id>` button per row, and a page without buttons with no keyboard (R3, R4.1–R4.3, R5).
  - Test: a stranger's `/list`, `/drop`, `/status` get no reply (R1.1, criterion 1).
  - Test: `/foo`, an AO3 link and plain text still reach `pipeline.handle` exactly as before; a document captioned `/list` still reaches the document flow (R2.3, criterion 12).
  - Test: a failing reply is logged with `warn` and not retried (R6.1).
  - Test: **every existing test in `src/telegram/bot.owner.test.ts`, `bot.follow.test.ts` and `bot.document.test.ts` passes unchanged**.

- [x] **T7 — `src/telegram/bot.ts`: the `dr:` tap handler** (test `src/telegram/bot.commands.test.ts`). **Shared code** (uses `Follows.unfollow` and `followsMessages`).
  - Test: tapping the middle of 3 buttons answers the query, unfollows that fic, replies "OK, I'm no longer following “Title”.", and edits the keyboard to the other 2 rows (R4.4, R4.5, R4.5a, criterion 5).
  - Test: tapping the last remaining button leaves the message with no keyboard (R4.5).
  - Test: a fic no longer followed → "I wasn't following that fic, so nothing changed.", no edit (R4.6, criterion 6).
  - Test: `unfollow` throws → `followSaveFailed` reply, no edit (R4.7).
  - Test: a stranger's tap is ignored (R1.1); a `uf:` tap still removes the whole keyboard as before (regression guard).

- [x] **T8 — Command menu and wiring: `registerCommandMenu`, `src/index.ts`** (tests `src/telegram/bot.commands.test.ts`, `src/app/daemon.test.ts` as needed).
  - Test: `registerCommandMenu` calls `setMyCommands` with the three commands, their descriptions, and scope `{ type: "chat", chat_id: ownerId }` (R2.5, criterion 13).
  - Test: a failing `setMyCommands` is logged with `warn` and does not throw (R2.5).
  - Wiring: `index.ts` builds `createCommands` from the daemon's `follows`, `queue` and `dailyCheck`, passes it to `createBot`, and calls `registerCommandMenu` without awaiting it before polling.

- [x] **T9 — End-to-end: drop vs. queue and daily check** (test `src/app/commands.e2e.test.ts`, in the style of `follow.e2e.test.ts`).
  - Test: a followed fic with an update item in the queue → a `dr:` tap unfollows it and the queue item is untouched; the queue still delivers it (R4.8, criterion 8).
  - Test: a fic dropped while a daily check is running is not checked by that run (R4.9, feature 6 R9.7).
  - Test: `/list` and `/status` with real `follows`, `queue` and `dailyCheck` instances read the same data the fakes did.

- [x] **T10 — Docs: README.md / README.es.md**.
  - A "Bot commands" section: what `/list`, `/drop` and `/status` show and do, that `/drop` never touches the queue, that times are in the Mac's local time, and that the menu appears only in the owner's chat.
  - Roadmap row 7 stays "Planned" until the manual verification below passes; then it is marked done.

## Manual verification (before closing the feature)

- [x] After `pnpm build` and then `bookcarrierctl restart` (restart runs the compiled `dist/`, it does not build), typing `/` in the chat with the bot shows `/list`, `/drop`, `/status` with their descriptions (criterion 13).
- [x] `/list` shows the real followed fics and the queue; the times match the Mac's clock (criteria 2, 14).
- [x] `/status` shows the followed count, the queue line and the daily check lines as expected (criteria 9, 10, 15).
- [x] `/drop` on the real bot: tapping one fic unfollows it, its button disappears and the others stay; `/list` no longer shows it (criterion 5).
- [x] Re-sending that fic's link and tapping Follow follows it again (the recovery path for a mistaken drop).
- [x] An AO3 link and a document sent as a file still work as before (criterion 12).

## Coverage: acceptance criterion → task

| Criterion                             | Task           |
| ------------------------------------- | -------------- |
| 1 stranger                            | T6, T7         |
| 2 `/list` both sections               | T3, manual     |
| 3 empty sections                      | T3             |
| 4 split over 4096                     | T1, T3         |
| 5 drop tap, others stay               | T5, T7, manual |
| 6 tap on not-followed                 | T7             |
| 7 `/drop` with nothing followed       | T5             |
| 8 drop leaves queue untouched         | T9             |
| 9 `/status` queue and deferral        | T4, manual     |
| 10 `/status` daily check              | T2, T4, manual |
| 11 `@botname`, trailing words         | T6             |
| 12 links, `/foo`, documents unchanged | T6, manual     |
| 13 command menu                       | T8, manual     |
| 14 local time                         | T1, manual     |
| 15 followed count                     | T4             |

## Coverage: requirement → task

| Requirement | Task                                                            |
| ----------- | --------------------------------------------------------------- |
| R1.1        | T6, T7                                                          |
| R2.1–R2.4   | T6 (R2.4: the commands have no AO3 or Kindle dependency, T3–T5) |
| R2.5        | T8                                                              |
| R2.6        | T1                                                              |
| R3.1–R3.6   | T1, T3, T6                                                      |
| R4.1–R4.3   | T5, T6                                                          |
| R4.4–R4.7   | T7                                                              |
| R4.8, R4.9  | T9                                                              |
| R5.1, R5.2  | T2, T4, T6                                                      |
| R6.1        | T6                                                              |

## Coverage gaps

- Telegram's real inline-keyboard limits are not exercised; the 50-button page is a conservative cap (design).
