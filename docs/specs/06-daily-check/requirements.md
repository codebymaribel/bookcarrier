# Requirements — Feature 6: Daily update check

See the [project principles](../_principles.md) and the specs of features [2](../02-retry-queue/requirements.md) (retry queue and AO3 rate-limit deferral) and [5](../05-follow/requirements.md) (follow). The findings behind each decision are in [research.md](./research.md).

> **Status: requirements approved by the owner on 2026-11-28; next: design.**
>
> _Changed 2026-11-28 (after the first approval, from the owner's answers to the design questions, `odd/tasks/06-daily-check.md` L7, L8): the check time is **UTC**, not the Mac's local time, so the daylight-saving requirement is gone (R2.1, R2.5, R3.1, R3.3, criteria 1–5); a fic the retry queue gave up on is not enqueued again for the same chapter count (new R6.8, criterion 25); a 403/5xx on the update download is explicit (new R6.9, criterion 26); R6.5, R3.5 and R9.2 are reworded. Each changed requirement carries its own note._
>
> _Changed 2026-11-28 (after the owner's discussion of R6.4, L12, L13): a fic skipped by R6.4 is done for that check and is looked at again only by the next daily check (R6.4, criterion 30); only give-ups of check-started downloads are recorded, a manual link's give-up records nothing (R6.8, criterion 31)._
>
> _Changed 2026-11-28 (after the owner's review, L10, L11): an invalid `dailyCheckTime` no longer stops the daemon: it logs a warning and disables the check (R2.2, criterion 2); a fic whose count is **lower** on AO3 is now replaced on the Kindle: the old file is deleted and the current version delivered (R5.8, criterion 22); a fic with a retry-queue item is skipped entirely, with no meta-only request (R6.4, criterion 28); the Completed status is never learned with an extra FanFicFare run (R7.1, R7.2); a deleted work also clears its queue item and check state and never touches the Kindle (R8.1, new R8.3, criterion 29). R6.8, R11.1 and R2.5 follow._

## Goal

Once a day, at a configurable UTC time, the bot checks every followed fic for new chapters, without downloading anything unless a fic grew. A fic with new chapters is downloaded and sent to the Kindle like any other delivery, and the owner gets one message for it. A followed fic found complete, or deleted from AO3, is unfollowed and the owner is told. When AO3 or the Kindle cannot be reached, the check stops and the rest is retried later; nothing is lost and nothing is repeated.

## Decisions made (2026-11-28)

Taken from the owner's answers in `odd/tasks/06-daily-check.md` (L3, L4); the originals are in the Log, these are their consequences.

- **New chapters:** the fic is downloaded and sent to the Kindle ("Lo baja y lo manda al Kindle").
- **Schedule:** once a day, with retries when AO3 or the Kindle cannot be reached.
- **Time:** a fixed, configurable time of day, in **UTC**, default `"12:00"` UTC, which is 09:00 in Argentina (UTC−3), so the original intent of a morning check is kept; the owner can change it.
  _Changed 2026-11-28: it was the Mac's local time, default `"09:00"` (the agent's recommendation to "hora local o UTC"), because the owner answered "hora utc mejor" (L7, L8). UTC has no daylight-saving changes, so that whole case disappears. The default moves from 09:00 to 12:00 so that, for the owner (UTC−3, no DST), it is still 09:00 on the clock; for a zone with DST the local hour would shift twice a year._
- **Notifications:** one message per updated fic ("Un mensaje por fic actualizado"); also one per automatic unfollow. Nothing when nothing changed.
- **Deleted fic (404):** it is unfollowed and the owner is told; its retry-queue item and check state are removed; the file on the Kindle is never deleted (R8).
  _Changed 2026-11-28: the queue and state clean-up and the "never delete from the Kindle" rule were added, because the owner said: "We notify the owner but dont delete it from the kindle. We delete it from our queue system." (L10)._
- **Invalid `dailyCheckTime`:** the daemon starts, logs a warning and the daily check is disabled until the config is fixed (R2.2). This deliberately differs from the other config fields, where an invalid value stops the start.
  _Added 2026-11-28, because the owner asked for a warning log instead of not starting, and clarified that what must not run is "the request to fanficfare" (L10, L11)._
- **Completed fic:** unfollowed and the owner told (feature 5, R6.5); if chapters were added first, they are delivered before.
- **Kindle unreachable:** "la misma cola": the feature 2 retry queue.
- **AO3 fails mid-check (429 or network):** the check stops, and the fics not yet checked are retried every 2 hours (until done or until the next daily check); AO3 is never hit while any queue item is deferred.
- **Inherited from feature 5 (research §4):** each fic is checked with `--meta-only`; the whole fic is downloaded only when `numChapters` grew.
- **Message for an updated fic:** the owner wrote _"Te envié un capitulo nuevo de "titulo"!!"_. All bot texts in this project are in English, so the specified wording is its English rendering, `I sent you a new chapter of “<title>”!!` (one new chapter) and `I sent you <N> new chapters of “<title>”!!` (more than one). The owner's Spanish wording is the source; the English rendering keeps the messages' language consistent, and the owner may ask for Spanish instead. It is sent when the updated fic is delivered, including when it is delivered later from the retry queue.
- **First run with no state:** when the configured time already passed today, _"Sí, chequea en el acto"_: the check runs immediately, then daily at the configured time.
- **One fic fails with an error that is neither 429 nor a network error** (for example 403, 5xx): _"Saltea ese fic y sigue con el resto"_: that fic is skipped and tried again in the next daily check; a warning is logged; the owner is told nothing.
- **AO3 reports fewer chapters than stored:** the previous file is deleted from the Kindle and the current version is downloaded and delivered like an update, with the normal delivery message (R5.8).
  _Changed 2026-11-28: it was _"Actualiza el conteo hacia abajo, sin avisar"_ (L5), lowering the stored count silently with no download and no message, because the owner reviewed it: "delete the previous version and download the new one (its a rare use case)", and answered "the normal delivery message" (L10, L11)._
- **A fic the queue gave up on:** _"No reencolar el mismo conteo"_ (L7): when the retry queue gives up on a download started by the check, the check remembers the chapter count it tried to deliver and does not enqueue that fic again until AO3 reports more chapters than that, or the owner sends its link by hand (R6.8).
- **An update download that fails with a 403 or 5xx:** _"Sí"_ (L7): it is treated like a manually sent link: retry queue, backoff, its messages; the check continues with the remaining fics (R6.9).
- **Defaults the owner accepted by not objecting:** the pause between fics is 60 s by default and configurable; a new daily check discards the previous check's remaining list, while the fic being checked at that moment finishes; while the queue is deferred, a postponed check waits until the later of the cooldown end and `deferredRetryMs`; unreadable metadata for several days is only logged; the check state lives in its own file, `~/.bookcarrier/daily-check.json`, with a configurable path; a check postponed for up to 24 h is silent (logged only).

## Scope

- A single recipient (the owner's Telegram ID).
- Every fic stored as followed (feature 5), AO3 only.
- All AO3 work, meta-only checks included, goes through the same one-at-a-time chain as downloads and queue retries (feature 2).

## Requirements (EARS)

### R1 — Owner only; nothing else changes

- R1.1: The check shall send messages only to the owner's Telegram ID. It adds no command and no button, so it exposes nothing to other users.
- R1.2: The system shall not change how a link the owner sends manually is handled (feature 1, 2 and 5 behavior, including the Follow and Unfollow buttons).

### R2 — Configuration

- R2.1: The system shall accept a new optional config field, `dailyCheckTime`, a time of day in **UTC** as a string `"HH:MM"` (24 h, `00:00` to `23:59`), defaulting to `"12:00"` (09:00 in Argentina, UTC−3).
  _Changed 2026-11-28: it was a local time of day defaulting to `"09:00"`, because the owner chose UTC (L7, L8); `"12:00"` UTC keeps the owner's morning check in Argentina._
- R2.2: When `dailyCheckTime` is present but not a valid `"HH:MM"` string (for example `"9:00"`, `"24:00"`, `"09:60"`, a number), the daemon shall still start and serve the owner normally, write a WARN log entry naming the field and the invalid value, and disable the daily check: the check shall make no request to FanFicFare (and no other work) until the config is fixed and the daemon restarted. This deliberately differs from the other config fields, whose invalid values stop the start (R2.3).
  _Changed 2026-11-28: it said "the system shall not start, naming the field, as it does for the other config fields", because the owner wrote "the system shall not start BUT leave a warning log entry" and clarified that what does not start is "the request to fanficfare" (L10, L11): a wrong check time must not take the whole bot down._
- R2.3: The system shall accept a new optional config field, `dailyCheckPauseMs`, the pause between two fics checked in one run, a non-negative integer, defaulting to `60000` (research §3). An invalid value shall stop the start, naming the field.
- R2.4: The system shall accept a new optional config field, `dailyCheckStatePath`, the path of the check's state file (R4), defaulting to `~/.bookcarrier/daily-check.json` (next to `followsPath`; `~` expanded and validated like `followsPath`).
- R2.5: `config.example.json` and the README's config table (EN and ES) shall document the new fields and their defaults. The `dailyCheckTime` documentation shall say that the time is **UTC**, give the Argentina example (`"12:00"` is 09:00 in Argentina, UTC−3; for another zone, add or subtract its offset) and say that an invalid value disables the check with a warning (R2.2).
  _Changed 2026-11-28: it only asked for the fields and defaults; now it also asks to say "UTC" and give the example, because a time that is no longer the Mac's local time would otherwise surprise the owner._
- R2.6: The retry delay of an interrupted check (R9) shall reuse the existing `deferredRetryMs` (default 2 hours), not a new field.

### R3 — Schedule, once per UTC day, catch-up

- R3.1: The system shall interpret `dailyCheckTime` in UTC, whatever the time zone of the Mac or of the process.
  _Changed 2026-11-28: it said the process's local time zone, not UTC (research §2), because the owner chose UTC (L7, L8)._
- R3.2: When the UTC time of day reaches `dailyCheckTime` and no check has started since that moment, the system shall start a check.
- R3.3: The system shall start at most one check per UTC day.
  _Changed 2026-11-28: it said "per local day, including on a day with a daylight-saving change" and spelled out the nonexistent and repeated local times, because UTC has no daylight-saving changes (L7, L8); that case no longer exists._
- R3.4: When the Mac was asleep or the daemon was not running at `dailyCheckTime`, the system shall start the missed check as soon as it can after the Mac wakes or the daemon starts, provided the check for that day has not started yet (catch-up). This includes a start with no stored state (R4.3): if today's (UTC) `dailyCheckTime` has already passed, the check starts at once; from then on it runs daily at `dailyCheckTime`.
- R3.5: When the Mac sleeps, the system shall not depend on a timer measuring the sleep: the decision "is a check due?" shall be made against the wall clock each time the system wakes up to look, and the system shall wake up to look at least as often as is needed for a missed check to start soon after wake. While nothing is due, each wake-up of the timer shall send no request to AO3 and do no file I/O (it only reads the clock), and the system shall keep no more than one timer (principles: no unnecessary polling; feature 2, R3.4).
  _Changed 2026-11-28: it said "It shall do no work" while nothing is due, which the capped timer, waking to read the clock, cannot literally satisfy; the wording now says what is meant (L7)._
- R3.6: When the daemon starts and there are no followed fics, a check shall do nothing and send nothing.
- R3.7: The check shall not start before the bot can send messages (polling started), so that no result is lost.

### R4 — Persisted check state

- R4.1: The system shall store, in a local JSON file, the time the last check started (R3), the fics of an interrupted check that still have to be checked (R9), and the chapter counts of the fics the retry queue gave up on (R6.8).
  _Changed 2026-11-28: the give-up records of R6.8 were added, because the owner asked not to enqueue the same count again (L7)._
- R4.2: The file shall be written atomically and carry a version number, with the guarantees of feature 2's queue state: a crash never leaves a half-written file, and a corrupt file is set aside (`<path>.corrupt-<timestamp>`), logged, and replaced by an empty state instead of stopping the daemon.
- R4.3: When the file is missing or empty, the system shall behave as if no check had ever run: R3.4 applies, so a check starts immediately when today's `dailyCheckTime` has passed, and otherwise at `dailyCheckTime`.
- R4.4: The time of a check shall be stored when it **starts** (R3.2), so a check that is interrupted or crashes is not repeated by the catch-up (R3.4) but continued by R9.

### R5 — Meta-only check of each followed fic

- R5.1: When a check runs, the system shall check each followed fic one after the other, in a stable order (the order of the follows file), asking FanFicFare for its metadata only (no chapters, no output file: `fanficfare <url> -m -j -z --no-output --non-interactive`, research §1).
- R5.2: The system shall wait `dailyCheckPauseMs` between the end of one fic's check and the start of the next one's. It shall not wait after the last fic.
- R5.3: The system shall run each meta-only request through the same one-at-a-time chain as downloads and queue retries, so AO3 never sees two requests from Bookcarrier at once.
- R5.4: The system shall accept `numChapters` as the feature 5 parser does (number or string with thousands separators, positive integer) and `status` as `Completed`, `In-Progress`, or unknown (feature 5, R2.2, R2.4).
- R5.5: When FanFicFare ends without usable metadata and without a failure that R5.9, R7, R8 or R9 define (for example a login page, an adult check, or an unusable `numChapters`), the system shall log a warning with the work id, leave that followed fic unchanged, say nothing to the owner (however many days it lasts) and go on with the next fic.
- R5.6: When a fic's `numChapters` equals its stored chapters and its status is not `Completed`, the system shall change nothing and send nothing.
- R5.8: When a fic's `numChapters` is lower than its stored chapters and its status is not `Completed` (a rare case), the system shall replace the previous version: it shall download the current version and deliver it to the Kindle through the existing pipeline and retry queue exactly as an update (R6.1, R6.3, R6.5, R6.9, R10.1; R6.8 applies, with the same count blocking, see there), and, once the new file is delivered, delete the previously delivered file of that fic from the Kindle's folder (`remotePath`). The stored count becomes the new, lower one when it is delivered (R6.2). The owner gets the **normal delivery message** of feature 5 (not the R6.6 "new chapters" text). If the previous file is not known or cannot be deleted, the new version is still delivered, a warning is logged, and nothing else happens.
  _Changed 2026-11-28: it said to lower the stored count silently, without downloading, because the owner wrote "delete the previous version and download the new one (its a rare use case)" and answered "the normal delivery message" (L10, L11). Consequence: a count that AO3 shows lower for a moment (for example a chapter temporarily hidden) replaces a longer file with a shorter one; the next check heals it (the count grows again, R6.1)._
- R5.9: When one fic's check fails with an error that is neither AO3's rate limit (429) nor a network error or timeout (for example HTTP 403 or 5xx, or a permission page), the system shall skip that fic: log a warning with the work id, leave it unchanged, send the owner nothing, not add it to the remaining list (R9) and go on with the next fic. It is checked again in the next daily check.
- R5.7: The system shall never start a request to AO3, nor wait for one, while any item of the retry queue is deferred (`queue.cooldownUntil()` is set). It shall follow R9 instead.

### R6 — New chapters

- R6.1: When a fic's `numChapters` is greater than its stored chapters and its status is not `Completed`, the system shall download the whole fic and deliver it to the Kindle through the existing pipeline (feature 1 and 2): the same download, upload, spool, failure classification and retry queue as a manual link, with the same one-at-a-time chain.
- R6.2: When the fic is delivered, the system shall update its stored chapters, status and title with those of the delivery, as for a re-delivery of a followed fic (feature 5, R6.1). Until it is delivered, the stored chapter count shall not change.
- R6.3: When the delivery fails with a transient error (Kindle unreachable, AO3 failure), the existing retry queue shall retry and, if the retry runs out, give up exactly as for a manual link (feature 2, R1, R3, R4, R8). The check shall not add any retry of its own for the Kindle.
- R6.4: While a fic has an item in the retry queue (in any stage), the system shall skip it entirely in a check: no meta-only request to FanFicFare, no enqueue and no download (the stored chapters still hold the old value, R6.2). A fic skipped for this reason counts as **done** for that check: it is removed from the remaining list (R9) and is never retried by the 2-hour retry; its next look is the **next daily check**, and the queue's own delivery already updates its stored count (R6.2).
  _Changed 2026-11-28: it only forbade enqueueing and downloading again, so the check still asked FanFicFare for its metadata, because the owner wrote "the system must skip it, not check it with fanficfare at all" (L10)._
  _Changed 2026-11-28: it did not say what happens to a skipped fic afterwards, because the owner chose "Next daily check" (L12, L13): no remaining-list entry and no 2 h retry for it._
- R6.5: When the download for a grown fic fails with AO3's rate limit (429), a network error or a timeout, the system shall stop the check and continue as in R9; the fic is the queue's from then on (R6.4).
  _Changed 2026-11-28: it said "ends up deferred by the AO3 rate limit (feature 2, R8)", because a first 429 does not defer: it enters the short backoff ladder and only an exhausted ladder defers, so the check would not have stopped when it should (L7)._
- R6.6: When a fic that the check found grown is delivered, the system shall send the owner **one message** for it, with the "Unfollow" button: `I sent you a new chapter of “<title>”!!` when one chapter was added, and `I sent you <N> new chapters of “<title>”!!` when more than one. `<N>` is the delivered `numChapters` minus the chapters stored before the delivery (R6.2), and `<title>` is the fic's title.
- R6.7: When the delivery is delayed by the retry queue, the owner gets the feature 2 messages as for any request, and the R6.6 message when it is finally delivered from the queue. A delivery that was not started by the check (a manually sent link) keeps feature 5's messages (R1.2).
- R6.8: When the retry queue gives up on a download **started by the check** (the retry window or the deferral limit ran out, feature 2 R4, R8.4; a permanent failure on a retry removed it; or the download failed permanently on its first attempt, R6.10), the system shall record, in the state file (R4.1) and per fic, the AO3 chapter count it was trying to deliver. While a record exists, the system shall not enqueue or download that fic again (it still checks its metadata, R5, sends nothing and logs it), until AO3 reports **more** chapters than the record (then R6.1 applies and the record is replaced by the new attempt's outcome), or the owner delivers the fic through a link they send manually (a manual delivery clears the record). A give-up of a download started by a link the owner sent manually records nothing: that fic is checked normally at the next check and, if its chapters grew, an update is enqueued (L13). For a replacement (R5.8, count lower than stored) the record blocks only the **same** count the queue gave up on. The record shall not change what R7.1 or R8 do. A record of a fic that is no longer followed, or whose work was deleted (R8), shall be dropped.
  _Changed 2026-11-28: a permanent failure on the first attempt (R6.10) is recorded too, because the owner asked for it (L9); the replacement rule for R5.8 and the drop on a deleted work were added because of the owner's review (L10)._
  _Added 2026-11-28, because the owner answered "No reencolar el mismo conteo" (L7): without it, a fic the queue gave up on would be enqueued again every day, with feature 2's messages each time._
  _Changed 2026-11-28: it is now explicit that only give-ups of check-started downloads are recorded, because the owner answered "Yes, treat it normally" for a manual link the queue gave up on (L12, L13)._
- R6.10: When the download of a grown fic, started by the check, fails on its **first attempt** with a permanent error (feature 1 and 2: for example FanFicFare cannot be launched, or it leaves an empty EPUB; the failure policy classifies it as permanent), the system shall tell the owner **once**, with the same message a manually sent link gets for that failure, and shall record the fic's AO3 chapter count like a queue give-up (R6.8): it is not enqueued or downloaded again until AO3 reports a higher chapter count than that record, or the owner sends its link manually. The check then continues with the next fic.
  _Added 2026-11-28, because the owner answered "Sí, una vez, como con un link manual" (L9). This resolves the tension between R6.7 (feature 2's messages "as for any request") and R11.1 ("nothing else"): the failure message of a check-started download is one of the messages R6.7 keeps, so R11.1 allows it, and the record is what keeps it to once instead of once a day._
- R6.9: When the download for a grown fic fails with an error that is not a 429, a network error or a timeout (for example HTTP 403 or 5xx), the system shall treat it like a manually sent link: the existing retry queue enqueues it, with its backoff and its messages (feature 2, R1, R3, R4, R8), and the check continues with the remaining fics.
  _Added 2026-11-28, because the owner confirmed "Sí" (L7); R6.5 only covered 429 and network errors._

### R7 — Completed fics

- R7.1: When a fic's status is `Completed` and its `numChapters` is **not** greater than the stored chapters, the system shall remove the follow without downloading, and tell the owner, naming the title, that the fic is complete and is no longer followed. The status is the one the meta-only check of that fic already returned (R5.1): the system shall never run FanFicFare an extra time just to learn whether a fic is complete.
  _Changed 2026-11-28: the "no extra run" sentence was added, because the owner asked that the status be read without "an additional run just to see it was already complete" and confirmed the behavior for no new chapters: "unfollow it and notify the user that its complete" (L10, L11). The behavior itself is unchanged._
- R7.2: When a fic's status is `Completed` and its `numChapters` **is** greater than the stored chapters, the system shall first deliver the fic as in R6 and, when delivered, the follow shall be removed and the owner told, in one message, that the fic was delivered, is complete and is no longer followed (feature 5, R6.4, R6.5). The Completed status that removes the follow is the one in the metadata of the update's own download (feature 5, R2.1), not the result of another run.
  _Changed 2026-11-28: it did not say where the status comes from, because the owner wanted the complete status "checked when it downloads the new chapter" (L10)._
- R7.3: When the delivery of the final chapters (R7.2) is pending in the retry queue, the follow shall stay until it is delivered, and a later check shall not enqueue it again (R6.4).

### R8 — Deleted fics

- R8.1: When FanFicFare reports that the work does not exist (HTTP 404 or 410, AO3's "Sorry, we couldn't find the work" page; research §1), the system shall remove the follow and tell the owner, naming the title (taken from the stored follow), that the fic is no longer on AO3 and is no longer followed.
- R8.2: A fic that is not found shall be removed only for that reason. A hidden or locked work, a login page, an adult check, a 403 or 5xx shall not remove the follow (R5.5, R9).
- R8.3: When a work is found deleted (R8.1), the system shall also remove any retry-queue item for that work, with its spool files, and any check state for it (its place in the remaining list and its give-up record, R6.8). It shall **never** delete the fic's file from the Kindle.
  _Added 2026-11-28, because the owner wrote: "if the fic is deleted in AO3. We notify the owner but dont delete it from the kindle. We delete it from our queue system." (L10)._

### R9 — AO3 429 or network error mid-check

- R9.1: When, during a check, FanFicFare fails with AO3's rate limit (429), a network error or a timeout (not an HTTP error such as 403 or 5xx, which is R5.9), the system shall stop the check at once, without checking further fics, and keep, in the persisted state (R4), the fics not yet checked, including the one that failed.
- R9.2: While fics remain, the system shall retry them every `deferredRetryMs` (R2.6) after the stop, checking from the remaining list as in R5, until the list is empty. When the list is empty it shall schedule no retry; the only wake-ups are the daily schedule's capped timer (R3.5), with no request to AO3 and no file I/O.
  _Changed 2026-11-28: it said "no periodic work", which the schedule's capped timer contradicts; now it says what is meant (L7)._
- R9.3: When the next daily check starts (R3.2) while fics remain from an interrupted one, the system shall discard the remaining list and run the new check fresh, over all followed fics. If a fic of the interrupted check is being checked at that moment, that check shall finish first, and the new check then starts.
- R9.4: When the daemon restarts with remaining fics, the system shall resume the retries from the persisted list, at the persisted time if it has not passed, otherwise at once (provided R9.5).
- R9.5: While any queue item is deferred (R5.7), the system shall postpone each retry instead of checking: it shall try again at the later of `queue.cooldownUntil()` and `deferredRetryMs` after the postponed attempt. A postponed retry, even one that lasts up to the 24 h deferral limit (feature 2, R8.4), is not an error and tells the owner nothing; it is logged.
- R9.6: The system shall not notify the owner when a check is interrupted or when a retry fails (feature 2, R6.3). It shall log each at warn level, once per interruption.
- R9.7: A fic that was removed from the follows (the owner tapped Unfollow, or R7, R8) while it was waiting in the remaining list shall be skipped.

### R10 — Kindle unreachable

- R10.1: When the Kindle is unreachable while a grown fic is being delivered, the existing retry queue shall handle it (feature 2, R1.3, R3): the check shall continue with the next fic and shall not stop (R6.3).

### R11 — Messages

- R11.1: The system shall send the owner one message per updated fic (R6.6), one per automatic unfollow (R7, R8), the feature 2 and failure messages of a download the check started (R6.7, R6.10), the normal delivery message of a replaced fic (R5.8), and nothing else: nothing when a check finds nothing, skips a fic, is interrupted or is postponed (R5.5, R5.6, R5.9, R3.6, R9.6).
  _Changed 2026-11-28: it allowed only the two message kinds, which contradicted R6.7; the messages of a check-started download are now listed, because the owner asked for the failure message once (L9); a lowered count (R5.8) is no longer silent but sends the normal delivery message (L10, L11)._
- R11.2: Every new text for the owner shall live in the owning context's `messages.ts`, in plain text (no `parse_mode`), as in feature 5.

## Out of scope for this feature

- Checking on demand (`/check`) or changing the time from Telegram.
- Listing followed fics, `/drop`, `/status` (feature 7).
- A different schedule per fic, more than one check a day, or a summary message of the whole check.
- Updating an EPUB in place or downloading only the new chapters (research §3; feature 5 research §4).
- Following fics from other sites, or documents.
- Notifying about changes other than new chapters, completion and deletion (title, summary, tags).
- Deleting files from the Kindle in any other case than R5.8's replaced version (a deleted or completed fic's file stays).

## Acceptance criteria (Given/When/Then)

1. **Given** `dailyCheckTime` is `"12:00"` and the Mac is awake, **when** the UTC clock reaches 12:00, **then** a check runs once; **and when** it is 12:30 UTC the same day, **then** no second check starts; **and given** the Mac's time zone is changed, **then** the check still fires at 12:00 UTC.
2. **Given** no `dailyCheckTime` in the config, **when** the daemon starts, **then** it behaves as `"12:00"` (UTC); **given** `"9:00"`, `"24:00"` or `"09:60"`, **then** the daemon still starts and serves the owner, a WARN log entry names `dailyCheckTime` and the invalid value, and no check ever runs (no FanFicFare request) until the config is fixed and the daemon restarted; **and given** another invalid field (for example `dailyCheckPauseMs`), **then** the daemon does not start, as before.
3. **Given** the Mac slept from 23:00 UTC to 15:00 UTC (past `"12:00"`) and no check ran today (UTC), **when** the Mac wakes, **then** the check starts soon after, once, and not at the next 12:00 UTC.
4. **Given** the daemon was down at 12:00 UTC and no check ran today (UTC), **when** it starts at 13:00 UTC, **then** the check runs once; **given** it already ran today, **then** it does not.
5. _Removed 2026-11-28: with the check time in UTC there is no daylight-saving case (owner: "hora utc mejor", L7). The number is kept so that references stay valid._
6. **Given** a check just started, **when** the daemon restarts, **then** the start time was stored and the catch-up does not run a second check that day.
7. **Given** 3 followed fics, **when** the check runs, **then** each is asked for metadata only, in order, with `dailyCheckPauseMs` between them and none after the last, and no EPUB is downloaded for a fic whose `numChapters` did not grow.
8. **Given** a followed fic stored with 12 chapters titled "T", **when** the check reads 14 and the status In-Progress, **then** the fic is downloaded and sent to the Kindle, the stored count becomes 14 when it is delivered, and the owner gets one message, `I sent you 2 new chapters of “T”!!`, with an Unfollow button; **and given** it read 13, **then** the message is `I sent you a new chapter of “T”!!`.
9. **Given** that fic, **when** the Kindle is unreachable at delivery, **then** it is enqueued by the existing retry queue, the check goes on with the next fic, the stored count is still 12 until delivery, and a later check does not enqueue it a second time; **and when** the Kindle comes back and the queue delivers it, **then** the owner gets the R6.6 message then.
10. **Given** nothing changed for any fic, **when** the check ends, **then** the owner receives no message.
11. **Given** a followed fic stored In-Progress with 12 chapters, **when** the check reads Completed with 12, **then** it is unfollowed without a download and without any extra FanFicFare run, and the owner is told it is complete and no longer followed.
12. **Given** the same fic, **when** the check reads Completed with 14, **then** the 2 new chapters are delivered first and, on delivery, the follow is removed and the owner is told once that it was delivered, is complete and is no longer followed, with the Completed status taken from that download's own metadata (no extra run).
13. **Given** FanFicFare says the work does not exist for a followed fic, **when** the check reads it, **then** the follow is removed and the owner is told its title and that it is gone from AO3; **given** a login or permission page instead, **then** the follow stays and nothing is sent. (Criterion 29 adds the queue and Kindle effects.)
14. **Given** the check is on its second of five fics, **when** FanFicFare fails with a 429, a network error or a timeout, **then** the check stops, fics 2 to 5 are kept, no message is sent, and the retries run every `deferredRetryMs`, until all are checked.
15. **Given** fics are waiting after an interruption, **when** the daemon restarts, **then** the retries resume from the stored list.
16. **Given** fics are waiting from yesterday's interrupted check, **when** today's check starts, **then** it checks all followed fics fresh and the old list is discarded; **and given** a fic of the old list is being checked at that moment, **then** that one finishes first.
17. **Given** any retry-queue item is deferred, **when** a check or a retry of an interrupted check is due, **then** no request is sent to AO3, nothing is reported to the owner (log only, even for up to 24 h), and it tries again at the later of the cooldown end and `deferredRetryMs` after the postponed attempt.
18. **Given** a fic that is unfollowed while waiting in the remaining list, **when** the retry reaches it, **then** it is skipped.
19. **Given** the owner sends an AO3 link manually, **when** a check is or is not due, **then** the link is handled exactly as before, with the Follow button as before.
20. **Given** the state file is corrupt, **when** the daemon starts, **then** it is set aside, the problem is logged, and the daemon starts as if no check had run (criterion 21).
21. **Given** no state file and today's `dailyCheckTime` has already passed, **when** the daemon starts, **then** a check runs at once and the next one is at the next `dailyCheckTime`; **given** the time has not passed yet, **then** it waits for it.
22. **Given** a followed In-Progress fic stored with 12 chapters, whose previous file is known, **when** the check reads 10, **then** the current version is downloaded and delivered through the pipeline, the previous file is deleted from the Kindle's folder once the new one is delivered, the stored count becomes 10 on delivery, and the owner gets the normal delivery message (feature 5's, not `I sent you … new chapters …`); **and given** the Kindle is unreachable, **then** it is enqueued by the retry queue like an update and the deletion happens after its delivery; **and given** the previous file is unknown or cannot be deleted, **then** the new version is still delivered and a warning is logged; **and given** the new file has the same name as the previous one, **then** nothing is deleted.
23. **Given** the check is on its second of five fics, **when** that fic fails with HTTP 403 or 5xx (not a 429, network error or timeout), **then** it is skipped with a warning logged and no message, fics 3 to 5 are still checked, and the skipped fic is checked again in the next daily check.
24. **Given** a followed fic whose metadata cannot be read (login page, adult check), **when** it happens on several days, **then** each time only a warning is logged and the owner is sent nothing.
25. **Given** a fic stored with 12 chapters whose check read 14, and the retry queue gave up on its download, **when** a later check reads 14 again, **then** nothing is downloaded or enqueued and the owner is sent nothing; **and when** a later check reads 15, **then** it is downloaded and delivered as in criterion 8; **and given** the record exists and the owner sends the fic's link by hand and it is delivered, **then** the record is cleared; **and given** the fic is no longer followed, **then** its record is dropped.
26. **Given** a followed fic stored with 12 chapters and a check that read 14, **when** its download fails with HTTP 403 or 5xx, **then** it is enqueued by the retry queue with its normal backoff and messages, and the check goes on with the next fic without stopping.
27. **Given** a followed fic stored with 12 chapters and a check that read 14, **when** its download fails on the first attempt with a permanent error (for example FanFicFare cannot be launched), **then** the owner gets once the same message a manually sent link gets for that failure, nothing is enqueued, the check goes on with the next fic, a later check that reads 14 sends nothing and downloads nothing, and one that reads 15 downloads it; **and given** the owner sends the link by hand and it is delivered, **then** the record is cleared.
28. **Given** a followed fic that has an item in the retry queue (any stage), **when** the check reaches it, **then** no FanFicFare request of any kind is made for it, nothing is enqueued or downloaded, nothing is sent, and the check goes on with the next fic.
29. **Given** a followed fic whose work FanFicFare reports as deleted, and a retry-queue item for it with spool files, **when** the check reads it, **then** the owner is told its title and that it is no longer on AO3, the follow is removed, the queue item and its spool files are removed, its place in the remaining list and its give-up record are gone, and nothing is deleted from the Kindle.
30. **Given** a followed fic that has a retry-queue item while a check runs, **when** the check reaches it, **then** it is skipped with no FanFicFare request, it is removed from the remaining list and is not part of any 2-hour retry of that check, and it is looked at again only by the next daily check (by then the queue's delivery has updated its stored count).
31. **Given** a link the owner sent manually whose download the retry queue gave up on, **when** the next check reads that followed fic, **then** it is checked normally, no give-up record exists for it, and if its chapters grew an update is enqueued as in criterion 8.
