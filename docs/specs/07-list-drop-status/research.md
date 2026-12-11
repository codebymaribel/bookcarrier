# Research — Feature 7: `/list`, `/drop`, `/status`

Findings gathered on 2026-12-11 by reading the code on `main` at 7cf62ca. Each finding names its source. Nothing here was run against Telegram, AO3 or the Kindle.

## 1. What earlier specs deferred to this feature

- 01 requirements:82, 03 requirements:129, 05 requirements:13/87, 05 design:209, 06 requirements:162 — `/list`, `/drop`, `/status` and "listing or managing followed fics from Telegram" are feature 7.
- 02 requirements:94 — "`/status` will read the queue we build here."
- 04 requirements:14 — "Telegram is not a control channel for this feature. A stopped bot cannot receive a 'start' message. `/status` stays in feature 7." 04 requirements:68 — "Showing the queue's items one by one or acting on them (feature 7, `/list` and `/drop`)."
- 06 research:104 said follows had no way to list followed fics "(feature 7 will add one)". That is outdated: feature 6 added `Follows.list()` (§3).

## 2. How the bot handles messages today

- `src/telegram/bot.ts:108` registers `ownerOnly(ownerId)` first: any update not from the owner is dropped without a reply. It covers commands and button taps too.
- `src/telegram/bot.ts:109-110`: **every** text message goes to `pipeline.handle(...)`. There is no command handler (`bot.command`) at all, not even `/start`. So `/list` today most likely gets the fanfic context's `noLink` reply ("I don't recognize a valid AO3 link in that message…", `src/fanfic/messages.ts:16-17`). To be confirmed with a test during design.
- Button taps: `bot.callbackQuery(FOLLOW_DATA, followTapHandler(...))` (`bot.ts:120`). Callback data is `fo:<work id>` (Follow) or `uf:<work id>` (Unfollow) (`bot.ts:57`). Any other tap is answered and ignored (`bot.ts:122`).
- On a successful Unfollow tap, `followTapHandler` calls `ctx.editMessageReplyMarkup()` with no markup (`bot.ts:139, 165`), which removes **the whole keyboard** of that message. That is fine for a delivery message with one button. It would wipe every button of a `/drop` list with several buttons (see requirements, open question Q1).
- All texts are plain text with no `parse_mode`, so a title with `_`, `*` or `[` cannot break a message (`src/follows/messages.ts:1-3`). Texts are in English.

## 3. State the commands can read

| Context | Read API that exists | Fields useful here | Source |
| --- | --- | --- | --- |
| follows | `Follows.list(): readonly FollowedFic[]`; `unfollow(workId)` → `unfollowed {title}` or `not-followed` | `workId`, `url`, `title`, `author`, `chapters`, `status`, `followedAt`, `updatedAt` | `src/follows/follows.ts:5, 18-25`; `src/fanfic/fic-meta.ts:5-20` |
| retry-queue | `Queue.items(): readonly QueueItem[]`; `cooldownUntil()` → earliest deferred next attempt while any item is deferred | `url`, `stage` (`download` or `upload`), `title` (only once downloaded), `attempts`, `firstQueuedAt`, `nextAttemptAt`, `lastError`, `deferred`, `updateFrom`/`updateTo` (daily-check update) | `src/retry-queue/queue.ts:72-81`; `src/retry-queue/state.ts:7-46` |
| daily-check | `DailyCheck.nextWakeAt()` → when the armed timer fires; `undefined` when none **and while a run is in progress** | State (`lastCheckAt`, `remaining`, `retryAt`, `gaveUp`) has **no public read accessor**: a new one is needed | `src/daily-check/daily-check.ts:37-47`; `src/daily-check/state.ts:3-13` |

- Follows mutations go through one promise chain, so a queue retry, a daily-check auto-unfollow and a button tap never overlap (`src/follows/follows.ts:97-120`). An unfollow from `/drop` that runs through `Follows.unfollow` inherits that.
- The queue item has no `title` while it is in the download stage, so a list of the queue must fall back to the URL (or work id).

## 4. What the control panel already shows

- `bookcarrierctl status` prints the daemon state, PID, last exit code and the queue split by stage: `queue_items`, `queue_download`, `queue_send` (`bin/bookcarrierctl:120-175`).
- The SwiftBar menu shows `Retry queue: D to download · S to send` (feature 4, T7). `/status` can reuse that wording for the queue line.
- Neither shows the daily check or the AO3 rate-limit deferral.

## 5. Telegram limits to keep in mind

- A message text is at most 4096 characters (Bot API `sendMessage`), so a long `/list` must be split.
- `callback_data` is at most 64 bytes; the existing `uf:<work id>` already fits (05 requirements R3.2).
- The maximum number of inline buttons per message and the maximum button label length are not checked yet; design must confirm them before deciding how `/drop` handles many followed fics.
