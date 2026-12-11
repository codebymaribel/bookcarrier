# Requirements — Feature 7: `/list`, `/drop`, `/status`

See the [project principles](../_principles.md) and the specs of features [2](../02-retry-queue/requirements.md), [5](../05-follow/requirements.md) and [6](../06-daily-check/requirements.md). The findings behind each decision are in [research.md](./research.md).

> **Status: requirements approved by the owner on 2026-12-11; open questions resolved. Next: design.**

## Goal

Three bot commands that let the owner see and manage what Bookcarrier is doing without opening the Mac: `/list` shows the followed fics and the pending retry queue, `/drop` stops following a fic picked from a list of buttons, and `/status` gives a short summary of the queue and the daily check.

## Decisions made (2026-12-11)

- **`/list` shows both, in sections:** followed fics first, then the pending retry queue.
- **`/drop` only unfollows a fic.** It never removes or cancels anything in the retry queue.
- **`/drop` is driven by buttons:** it answers with one button per followed fic and the owner taps the one to drop.
- **`/status` = queue summary + daily check:** queue counts per stage, whether AO3's rate-limit deferral is active and until when, and the last and next daily check. It does **not** probe the Kindle over SSH.
- **After a drop tap, the other buttons stay** (Q1), so several fics can be dropped from the same message.
- **Times are shown in the Mac's local time** (Q2), e.g. "today 09:00".
- **The three commands are registered in Telegram's command menu** (Q3).
- **No confirmation before dropping** (Q4), as with the Unfollow button.
- **`/status` also shows how many fics are followed** (Q5).

## Scope

- A single recipient (the owner's Telegram ID).
- The commands only read the state the daemon already keeps in memory, except `/drop`, which unfollows through the existing follows API.
- Messages and button taps are processed one at a time, in arrival order, as in the earlier features.

## Requirements (EARS)

### R1 — Owner filtering

- R1.1: When the daemon receives `/list`, `/drop`, `/status` or a `/drop` button tap whose `from.id` is not the owner's, the system shall ignore it without replying. (The existing `ownerOnly` middleware already covers it.)

### R2 — Commands

- R2.1: When the owner sends `/list`, `/drop` or `/status` (also with the `@<botname>` suffix Telegram adds in some clients), the system shall run that command and shall not treat the text as an AO3 link.
- R2.2: Any text after the command shall be ignored.
- R2.3: Any other text, including an unknown command, shall keep its current behavior (the AO3 link pipeline).
- R2.4: The commands shall make no request to AO3 and no connection to the Kindle.
- R2.5: When the daemon starts, the system shall register `/list`, `/drop` and `/status`, each with a one-line description, in Telegram's command menu. When that registration fails, the system shall log a warning and keep running; the commands still work when typed.
- R2.6: Every time shown by these commands shall be in the Mac's local time zone.

### R3 — `/list`

- R3.1: When the owner sends `/list`, the system shall reply with a "Following" section and then a "Retry queue" section, each headed with its item count.
- R3.2: Each followed fic shall be listed with its title, author and the chapter count delivered, in the order they were followed (oldest first).
- R3.3: Each queue item shall be listed with its title (or its AO3 link when the title is not known yet, i.e. still waiting to download), its stage (waiting to download / waiting to send to the Kindle), and when the next attempt is due. A deferred item (AO3 rate limit) shall say so.
- R3.4: An empty section shall say so in one line ("You're not following any fic." / "The retry queue is empty.") instead of being omitted.
- R3.5: When the reply would exceed Telegram's 4096-character limit, the system shall split it into several messages, never splitting one fic across two messages.
- R3.6: `/list` shall not write any file.

### R4 — `/drop`

- R4.1: When the owner sends `/drop` and follows at least one fic, the system shall reply with a short instruction and one inline button per followed fic, labelled with its title, in the same order as `/list`.
- R4.2: When the owner sends `/drop` and follows no fic, the system shall reply "You're not following any fic." with no buttons.
- R4.3: Each button's `callback_data` shall meet feature 5's R3.2 (at most 64 bytes, an action prefix and the work id only, never the title).
- R4.4: When the owner taps one of those buttons, the system shall answer the callback query, unfollow the fic through the same path as feature 5's Unfollow button (R4.1 there), and reply that it is no longer followed, naming its title.
- R4.5: After a successful drop, the tapped fic's button shall disappear from the list message and the other buttons shall stay. When it was the last button, the message shall be left with no buttons.
- R4.5a: A tap shall unfollow at once, with no confirmation step.
- R4.6: When the tapped fic is no longer followed (dropped before, or auto-unfollowed by the daily check because it was completed), the system shall reply that it was not being followed and change nothing (feature 5's R4.2).
- R4.7: When the follows file cannot be written, the system shall tell the owner (feature 5's message) and leave the buttons as they were, so the tap can be repeated.
- R4.8: Dropping a fic shall not remove or change any retry-queue item. An update of that fic already in the queue is still delivered.
- R4.9: A fic dropped while a daily check is in progress shall not be checked by that run afterwards.

### R5 — `/status`

- R5.1: When the owner sends `/status`, the system shall reply with one message containing:
  - how many fics are followed: "Following: N fics" ("1 fic" when there is one);
  - the retry queue split by stage, with the same wording as the menu bar: "Retry queue: D to download · S to send";
  - when AO3's rate-limit deferral is active, a line saying so and until when (the queue's earliest deferred attempt);
  - when the last daily check started, or that none has run yet;
  - when the next daily check is due; or, while a check is in progress, that it is running and how many fics it has left; or, when it is paused waiting to retry, until when and how many fics are left.
- R5.2: `/status` shall not write any file.

### R6 — Failures

- R6.1: When sending a reply to a command fails, the system shall log a warning and keep running; it shall not retry the reply.

## Acceptance criteria

1. `/list`, `/drop`, `/status` from a stranger get no reply and change nothing.
2. `/list` with 2 followed fics and 1 queue item in the download stage shows both sections with counts; the queue item shows its AO3 link and "waiting to download".
3. `/list` with nothing followed and an empty queue shows both empty-section lines.
4. `/list` with enough followed fics to pass 4096 characters arrives as several messages, none cutting a fic in half.
5. `/drop` with 3 followed fics shows 3 buttons; tapping one unfollows it (follows file updated), replies "OK, I'm no longer following “Title”.", and that button disappears while the other 2 stay.
6. Tapping the same fic's button again (from an older `/drop` message) replies "I wasn't following that fic, so nothing changed." and changes nothing.
7. `/drop` with nothing followed replies "You're not following any fic." with no buttons.
8. Dropping a fic that has an update waiting in the retry queue leaves the queue item untouched.
9. `/status` with 1 item to download, 2 to send and AO3 deferred shows "Retry queue: 1 to download · 2 to send" and the deferral line with its end time.
10. `/status` before any daily check says none has run yet and shows the next scheduled time; during a check it says it is running and how many fics are left.
11. `/list@<botname>` and `/status extra words` behave like `/list` and `/status`.
12. An AO3 link and an unknown command such as `/foo` behave exactly as before this feature.
13. After a restart, typing `/` in the chat with the bot shows `/list`, `/drop` and `/status` with their descriptions.
14. A time shown by `/list` or `/status` matches the Mac's clock, not UTC.
15. `/status` with 3 followed fics shows "Following: 3 fics"; with 1, "Following: 1 fic"; with none, "Following: 0 fics".

## Out of scope

- Removing or cancelling retry-queue items (`/drop` only unfollows).
- Probing the Kindle from `/status`.
- Following a fic from `/list`, or any other action from `/list`.
- Showing the daemon's PID, uptime or launchd state (that is `bookcarrierctl status`; a stopped daemon cannot answer `/status` anyway).

## Open questions for the owner

- ~~Q1–Q5~~ answered on 2026-12-11 (see Decisions): keep the other buttons; Mac local time; register the command menu; no confirmation; followed count in `/status`.
