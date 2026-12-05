# Tasks — Feature 6: Daily update check

Each task ships with its test (Vitest). See [design.md](./design.md) and [requirements.md](./requirements.md); findings in [research.md](./research.md).

Prerequisites:

- Feature 5 is merged into `main` (`7d147a5`); branch `feature/06-daily-check`.
- Tests are colocated as `src/<ctx>/x.test.ts`; cross-context imports go through `index.ts` (DDD layout). `src/fanfic` never imports grammY; `src/daily-check` imports `fanfic`, `follows` and `shared` only through their `index.ts`, and never `kindle` or `retry-queue`.
- **No test touches AO3 or FanFicFare**: fake `spawn`/runners, fake `fetchMeta`, `download`, `upload` and `removeFromKindle`, fake clock (`now`) and Vitest fake timers. Time-zone-sensitive tests set `process.env.TZ` and restore it in teardown. Scratch dirs come from `mkdtemp` and are removed in teardown.
- Tasks marked **Shared code** change code that existing features also use: each carries a regression-guard bullet ("every existing test in `<file>` passes unchanged"). Each task is one unit of behavior, sized for a commit of about 400 lines at most (code plus tests); if a task grows past that, split it at the bullet boundaries.
- The AO3 request budget is not spent before the manual verification: the real network-error stderr is captured offline (T1) and one real meta-only run happens at the end.

The order follows the dependencies: pure helpers and small leaf changes first, then the shared stores and the Kindle delete, then the pipeline, then the check itself, and the wiring, the end-to-end test and the docs last.

## Tasks

- [x] **T1 — `src/fanfic/failure.ts`: `classifyAo3Failure`, `ao3FailureOf`, `isStoryGone`** (test `src/fanfic/failure.test.ts`). **Shared code** (additions only).
  - `Ao3FailureKind = "rate-limited" | "network" | "http-error" | "other"`; exported through `src/fanfic/index.ts`.
  - Test: a 429 traceback (`HTTPErrorFFF … (429)`, `429 Client Error`, `Too Many Requests`) → `rate-limited`; `HTTPErrorFFF … (403)`, `(503)` and "you don't have permission" → `http-error`; a work id that merely contains `429` → not `rate-limited` (R9.1, R5.9).
  - Test: `requests.exceptions.ConnectionError`/`ReadTimeout`/`SSLError`, "Max retries exceeded", "Name or service not known", "Network is unreachable", "Connection reset" → `network`; an unknown traceback → `other` (not `network`, design "Unrecognized failures") (R9.1, R5.9).
  - Test: `ao3FailureOf(DownloadFailedError("timeout"))` → `network`; `exit-code` is classified from its stderr and message; any other error → `other` (R9.1: a timeout counts as network).
  - Test: `isStoryGone`: `StoryDoesNotExist`, `Story does not exist: (…)`, `(404)`, `(410)`, `HTTP Error 404` → true; a login or adult-check text, `(403)`, `(503)`, empty → false (R8.1, R8.2).
  - Test: **every existing test in `src/fanfic/failure.test.ts` passes unchanged** (`classifyFailure`, `isRateLimited`).
  - One-off, outside the suite: run `fanficfare` on a canonical URL **with the network off** (nothing leaves the machine), and add the captured stderr as a fixture for the `network` test above.

- [x] **T2 — `src/fanfic/meta-check.ts`: `fetchFicMeta`, the meta-only runner** (test `src/fanfic/meta-check.test.ts`). `spawn` mocked, as in `downloader.test.ts`. Uses T1; exported through `src/fanfic/index.ts` with `MetaResult`.
  - Test: the arguments are exactly `<url> -m -j -z --no-output --non-interactive`, `cwd` is the given directory, stdin is ignored (R5.1).
  - Test: stdout with one JSON object, `numChapters` `12`, `"12"` and `"1,204"`, `status` `Completed`/`In-Progress`/other → `meta` with `12`, `12`, `1204` and the three statuses; leading noise before the first `{` is tolerated (R5.4).
  - Test: exit 0 with JSON whose `numChapters` is `0`, `"abc"` or missing → `unusable`, not `gone` (R5.5).
  - Test: exit 0, no JSON, stdout `Story does not exist: (…)` → `gone` (R8.1); a JSON whose title contains that phrase → `meta`, not `gone`.
  - Test: exit 0, no JSON, `Adult check required…`, `Login Failed on non-interactive…` or empty stdout → `unusable`, **never** `gone` (R8.2, R5.5, acceptance criteria 13 and 24).
  - Test: exit 1 with a 429 traceback → `failed`/`rate-limited`; with `HTTPErrorFFF … (403)` and `(503)` → `failed`/`http-error`; with the offline network fixture (T1) → `failed`/`network`; an unknown traceback → `failed`/`other` (R9.1, R5.9, criteria 14 and 23).
  - Test: no exit within `timeoutMs` → the process is killed and the result is `failed`/`network` (R9.1).
  - Test: `spawn` emitting `error` (ENOENT) → rejects with `DownloadLaunchError`, never `gone`; stdout above 1 MiB → `unusable`.
  - Test: the process is never given a download flag (`-f`, `-o`, `--json-meta-file`): no EPUB is requested (R5.1, criterion 7).

- [x] **T3 — `src/shared/config.ts`: `dailyCheckTime`, `dailyCheckPauseMs`, `dailyCheckStatePath`, `configWarnings`** (test `src/shared/config.test.ts`). **Shared code** (`ResolvedConfig` changes shape for one field).
  - `ResolvedConfig.dailyCheckTime: string | undefined` and `configWarnings: readonly string[]`; the other two fields follow the usual rule. `parseConfig` stays pure.
  - Test: absent → `dailyCheckTime` `"12:00"`, `dailyCheckPauseMs` `60000`, `dailyCheckStatePath` `~/.bookcarrier/daily-check.json` expanded; `~/x.json` expanded (R2.1, R2.3, R2.4, criterion 2).
  - Test: `"00:00"`, `"09:05"`, `"23:59"` valid, no warning (R2.1).
  - Test: `"9:00"`, `"24:00"`, `"09:60"`, `930`, `""` → **no** `ConfigError`: `dailyCheckTime` is `undefined` and `configWarnings` has one entry naming `dailyCheckTime` and the printed invalid value (R2.2, criterion 2).
  - Test: an invalid time next to another invalid field (for example `dailyCheckPauseMs: -1`) still throws `ConfigError` for the other field, and its problems do not include `dailyCheckTime` (R2.2, R2.3).
  - Test: `dailyCheckPauseMs` `0` accepted; `-1`, `1.5`, `"60"` → `ConfigError` naming the field (R2.3).
  - Test: `dailyCheckStatePath` empty or non-string → `ConfigError` naming the field (R2.4); `deferredRetryMs` is the only retry-delay field (R2.6).
  - Test: **every existing test in `src/shared/config.test.ts` passes unchanged**; the existing `ResolvedConfig` consumers still type-check.

- [x] **T4 — `src/daily-check/schedule.ts`: UTC time rules** (test `src/daily-check/schedule.test.ts`). Pure, no I/O; new context folder.
  - `parseTimeOfDay`, `latestScheduledAtOrBefore`, `nextScheduledAfter`, `isDue`, `DAY_MS`.
  - Test: `"12:00"` is due at 12:00 UTC with `lastCheckAt` yesterday, not due at 12:30 UTC once `lastCheckAt` ≥ 12:00 today (R3.2, R3.3, criterion 1).
  - Test: slept 23:00→15:00 UTC with `lastCheckAt` yesterday → due once (R3.4, criterion 3); down at 12:00 and started at 13:00 → due once, and not due when it already ran today (criterion 4).
  - Test: no state (`undefined`): time passed today → due; not yet passed → not due (R4.3, criteria 21); `"23:30"` and a start at 00:10 UTC with `lastCheckAt` before 23:30 yesterday → due (catch-up across midnight).
  - Test: `nextScheduledAfter` before the time → today's instant, after it → tomorrow's, across the UTC midnight (R3.5).
  - Test: the results are identical with `process.env.TZ` set to `America/New_York` and `America/Argentina/Buenos_Aires`, and across 2026-03-08 and 2026-11-01 (R3.1, criterion 1 last clause).

- [x] **T5 — `src/fanfic/{fic-meta,downloader}.ts`: `FicMeta.remoteFile`** (tests in `fic-meta.test.ts` and `downloader.test.ts`). **Shared code.**
  - `FicMeta.remoteFile?: string`, set by the downloader's `readMeta` to `basename(result.filePath)`; `parseFicMeta` is untouched.
  - Test: the downloader's `meta.remoteFile` equals the EPUB's file name, including a title whose accents FanFicFare turned into `_` (R5.8, design "which file is the previous one").
  - Test: with no readable metadata, `meta` is still `undefined` with its warning (feature 5 behavior).
  - Test: **every existing test in `src/fanfic/fic-meta.test.ts` and `src/fanfic/downloader.test.ts` passes unchanged.**

- [x] **T6 — `src/follows/follows.ts`: `list()` and `remoteFile`** (test `src/follows/follows.test.ts`). **Shared code.**
  - `Follows.list()` returns the followed fics in file order; `parseMeta` accepts an optional `remoteFile` (a non-empty string without `/`, otherwise dropped); `onDelivered` stores `meta.remoteFile` (`?? existing.remoteFile`) on `updated`; `recent` entries carry it so `follow()` keeps it.
  - Test: `list()` returns the followed fics in order, as a snapshot (mutating it changes nothing) (R5.1).
  - Test: `onDelivered` with a lower `meta.chapters` on a followed in-progress fic stores the lower count and returns `updated` (R5.8, R6.2).
  - Test: a delivery with `remoteFile` stores it; a later delivery without one keeps the old; `follow()` from `recent` keeps it; a follows file written before this feature (no `remoteFile`) loads with no corrupt backup (R5.8).
  - Test: **every existing test in `src/follows/follows.test.ts` passes unchanged** (every `onDelivered` row, the 10-entry limit, serialization).

- [x] **T7 — `src/retry-queue/`: `updateFrom`, `updateTo`, `replaces`, and `remoteFile` in `meta`** (tests in `queue.test.ts` and `state.test.ts`). **Shared code.**
  - Optional fields on `QueueItem` and `EnqueueInput`; `enqueue` copies them, `promoteToUpload` keeps them; `state.ts` validates them (positive safe integers; `replaces` a non-empty string without `/`), dropping an invalid value and keeping the item; `isFicMeta` accepts `remoteFile`.
  - Test: an item with `updateFrom`, `updateTo` and `replaces` survives a write and a read; survives `promoteToUpload` (R6.7, R6.8, R5.8).
  - Test: a queue file written before the feature loads with the fields undefined and no corrupt backup; an invalid value is dropped and the item kept; a `meta` with `remoteFile` round-trips.
  - Test: the three fields coexist with `deferred` and `meta` (feature 5 T6 cases) intact.
  - Test: **every existing test in `src/retry-queue/queue.test.ts`, `state.test.ts`, `scheduler.test.ts` and `spool.test.ts` passes unchanged.**

- [x] **T8 — `src/kindle/ssh.ts`: `removeFromKindle`** (test `src/kindle/ssh.test.ts`). **Shared code** (addition; exported through `src/kindle/index.ts`). `spawn` mocked, as the `existsOnKindle` tests.
  - Test: runs `ssh -p <port> <common args> user@host rm -f -- '<path>'`, the remote command as **one** argument, no local shell (R5.8; feature 3 quoting rules).
  - Test: a file name with `'`, `$`, spaces and a newline is quoted byte for byte; no `-r` and no unquoted glob ever appears.
  - Test: exit 0 resolves; exit 1, exit 255, a signal and a timeout reject with `UploadFailedError`; an unusable key or a missing `ssh` binary rejects with `UploadConfigError` and launches nothing.
  - Test: **every existing test in `src/kindle/ssh.test.ts`, `uploader.test.ts` and `shell-quote.test.ts` passes unchanged.**

- [x] **T9 — `src/daily-check/state.ts` and messages** (tests `src/daily-check/state.test.ts`, `src/daily-check/messages.test.ts`, and `src/fanfic/messages.test.ts`). **Shared code** only for `src/fanfic/messages.ts` (one new text).
  - `DailyCheckState`, `emptyDailyCheckState`, `parseDailyCheckState`, `DailyCheckStore` (via `createJsonFileStore`); `src/daily-check/messages.ts` (`completeUnfollowed`, `noLongerOnAo3`); `deliveredNewChapters` in `src/fanfic/messages.ts`; `src/daily-check/index.ts` exports.
  - Test: parse round trip with and without `gaveUp`; wrong version, bad `remaining`, bad `retryAt`, bad `gaveUp` (non-digit key, zero, fraction) → `undefined` (R4.1, R4.2).
  - Test: with a store in a temp directory: a missing file → empty state; a corrupt file is moved to `<path>.corrupt-<ts>` and the state is empty (R4.2, R4.3, criterion 20).
  - Test: `deliveredNewChapters("T", 1)` is `I sent you a new chapter of “T”!!` and `("T", 2)` is `I sent you 2 new chapters of “T”!!`; a title with `_`, `*` and `[` is kept literally (R6.6, R11.2, criterion 8).
  - Test: `completeUnfollowed` and `noLongerOnAo3` name the title; `noLongerOnAo3` says the Kindle copy stays (R7.1, R8.1, R8.3).
  - Test: **every existing test in `src/fanfic/messages.test.ts` passes unchanged.**

- [x] **T10 — `src/fanfic/pipeline.ts`: shared request body, `checkMeta`, `discardQueued`** (tests in `src/fanfic/pipeline.test.ts`; fakes as in the existing tests). **Shared code** (the extraction of `handle`'s body is the main regression risk). Uses T2.
  - Extract the download → upload → notice → discard sequence of `handle` into one internal function with no behavior change; add `PipelineDeps.fetchMeta`; `queue` `Pick` gains `"items"`; add `Pipeline.checkMeta` and `Pipeline.discardQueued`.
  - Test: **every existing test in `src/fanfic/pipeline.test.ts` passes unchanged** (only the new optional dependency is added to the test setup); the existing `handle` tests also show the message order and the call order are unchanged (R1.2, criterion 19).
  - Test: `checkMeta` runs inside the chain: a manual `handle` and a `checkMeta` started together never overlap (deferred promises), and no download runs during a meta run (R5.3).
  - Test: `checkMeta` with a queue item whose `url` matches → `in-queue` with **no** `fetchMeta` call, whatever the stage (R6.4, criterion 28); with `queue.cooldownUntil()` set → `cooling-down{until}` and no `fetchMeta` call (R5.7, criterion 17).
  - Test: `checkMeta` prepares a spool directory, passes it to `fetchMeta`, discards it afterwards, also when `fetchMeta` throws; a `DownloadLaunchError` is rethrown; every `MetaResult` kind passes through unchanged (R5.1, R5.3).
  - Test: `discardQueued` removes only the items with that URL, discards each one's spool, resolves how many, runs inside the chain, and never calls `removeFromKindle` or any give-up hook (R8.3, criterion 29).

- [x] **T11 — `src/fanfic/pipeline.ts`: `deliverUpdate`, delivery messages and the first-attempt failure** (tests in `src/fanfic/pipeline.test.ts`). **Shared code** (`deliveryNotice` gains an optional argument). Uses T7, T9, T10.
  - `UpdateRequest` (`fromChapters`, `toChapters`, `replaces?`), `UpdateDelivery`; `deliveryNotice(title, meta, updateFrom?)` chooses the text; the enqueue stores `updateFrom`/`updateTo`/`replaces`; `retry()` passes `current.updateFrom`.
  - Test: guards inside the chain: `in-queue` and `cooling-down` make no `download` call (R6.4, R5.7, criteria 17 and 28); no `ack` is sent (R11.1).
  - Test: happy path, `meta.chapters` 14 vs `updateFrom` 12 → one message `deliveredNewChapters(title, 2)` with the `unfollow` action; 13 → the singular text; the title is `meta.title` (R6.1, R6.2, R6.6, criterion 8); `onDelivered` stored the new count.
  - Test: `N ≤ 0` (delivered count not above `updateFrom`, including every replacement) → feature 5's `deliveredFollowUpdated` with `unfollow`, never "0 new chapters" (R5.8, R6.6, criterion 22).
  - Test: `onDelivered` → `completed` → the single `deliveredCompletedUnfollowed`, no button; the Completed status comes from the download's own metadata and `fetchMeta` is **not** called (R7.2, R7, criterion 12).
  - Test: Kindle failure (upload) → enqueued at stage `upload` with `updateFrom`, `updateTo`, `replaces`, feature 2's `queuedUpload` text, result `queued{ao3Unreachable:false}`; the check is not stopped (R6.3, R6.7, R10.1, criteria 9 and 10).
  - Test: download failing with 429, a network error or a timeout → enqueued, `queued{ao3Unreachable:true}` (R6.5, criterion 14); download failing with HTTP 403 or 5xx → enqueued with feature 2's text and backoff, `ao3Unreachable:false` (R6.9, criterion 26).
  - Test: a later delivery from `retry()` of such an item sends the new-chapters text (R6.7, criterion 9); a retry of an item without `updateFrom` still sends feature 5's text (R6.7, R1.2, criterion 19).
  - Test: a permanent failure on the first attempt (`DownloadLaunchError`, an empty EPUB, `UploadConfigError`) → exactly one `failureMessage(err, title)` text, the same `handle` sends for it; nothing enqueued; spool cleaned; result `failed` (R6.10, criterion 27).
  - Test: **every existing test in `src/fanfic/pipeline.test.ts` passes unchanged.**

- [x] **T12 — `src/fanfic/pipeline.ts`: give-up and manual-delivery hooks, and the R5.8 delete** (tests in `src/fanfic/pipeline.test.ts`). **Shared code.** Uses T8, T11.
  - `PipelineDeps.updates?: { gaveUp; deliveredManually }`, `PipelineDeps.removeFromKindle`, the `deleteReplaced` step after a successful upload in `deliverUpdate` and `retry()`.
  - Test: a retry that gives up (window ran out), one that gives up at the 24 h deferral limit, and one removed for a permanent failure each call `updates.gaveUp({workId, chapters: updateTo})` after feature 2's message; an item **without** `updateTo` (a manual link) calls nothing (R6.8, criteria 25 and 31).
  - Test: the first-attempt permanent failure of T11 also calls `gaveUp` with `toChapters` (R6.10, criterion 27).
  - Test: a successful `handle` and a successful retry of an item without `updateFrom` call `deliveredManually(workId)`; a delivery started by the check does not; a manual link that fails calls nothing (R6.8, criteria 25 and 31).
  - Test: a throwing hook is logged and does not change the delivery or the queue.
  - Test: replacement (R5.8): after a successful upload `removeFromKindle` is called once with `remotePath` + `replaces` and the upload options, and the delivery message is the normal `deliveredFollowUpdated` (criterion 22).
  - Test: not called when `replaces` is undefined, when it equals the new file's base name (nothing deleted: scp overwrote it), or when it is unsafe (empty, `.`, `..`, contains `/` or NUL; a warning is logged) (R5.8, criterion 22).
  - Test: a failing `removeFromKindle` logs a warning and the delivery stands: message sent, `onDelivered` called, queue item removed, spool cleaned (R5.8).
  - Test: the upload failing (Kindle asleep) enqueues with `replaces` and does **not** delete; the retry's successful upload then deletes once (R5.8, criterion 22).
  - Test: **every existing test in `src/fanfic/pipeline.test.ts` passes unchanged.**

- [x] **T13 — `src/daily-check/daily-check.ts`: scheduler, persistence and run loop** (test `src/daily-check/daily-check.test.ts`). Fake `now`, Vitest fake timers, fake `pipeline`/`follows`/`notify`, a store in a temp directory. Uses T4, T9.
  - `createDailyCheck`, `WAKE_CAP_MS`; `start`, `stop`, `nextWakeAt`; the serialized state writes; the per-fic decisions are stubbed to "done" here and filled in by T14.
  - Test: nothing runs before `start()` (R3.7); with the time reached, one run starts and none starts at +30 min (R3.2, R3.3, criterion 1).
  - Test: exactly **one** timer is armed at any time, never two; its delay is `min(next event − now, 15 min)`; a wake-up while nothing is due does no request and no file write (the store is not touched) (R3.5, R9.2).
  - Test: `now` jumps 10 h without the timer firing (simulated sleep), then the next wake-up starts the check once (R3.5, criterion 3).
  - Test: startup catch-up: down at the time, `lastCheckAt` yesterday → one check at once, none when it already ran today (R3.4, criterion 4); no state and the time passed → at once, the next at the next time; not passed → waits (R4.3, criterion 21).
  - Test: `lastCheckAt` is persisted **before** the first request; a restart (new `createDailyCheck` over the same file) does not run a second check that day but resumes the unfinished list (R4.4, R9.4, criteria 6 and 15).
  - Test: the fics are asked in the follows' order, `pauseMs` apart, and not after the last one; a fic that made no request (unfollowed, in-queue) is not followed by a pause (R5.1, R5.2, criterion 7).
  - Test: an interruption (a fake `checkMeta` result `failed` rate-limited, network or timeout) on fic 2 of 5 stops at once, keeps `[2..5]` and `retryAt = now + retryMs`, sends nothing, logs a warning once; the retry runs from the remaining list every `retryMs` until empty, then schedules no retry (R9.1, R9.2, R9.6, criterion 14).
  - Test: `cooling-down{until}` stops with `retryAt = max(until, now + retryMs)`, sends nothing, logs at info, also across a 24 h cooldown by repeating the postponement (R5.7, R9.5, criterion 17).
  - Test: a new UTC day while a run is in progress: the fic in flight finishes first, then the old remaining list is discarded and a fresh check over all followed fics starts (R9.3, criterion 16).
  - Test: a fic unfollowed while waiting in `remaining` is skipped without a request and without a pause (R9.7, criterion 18).
  - Test: no followed fics → no call and no message, the run still records `lastCheckAt` (R3.6).
  - Test: `stop()` clears the wake-up timer and the pause timer and ends the loop with no further call; afterwards no timer is left (R3.5, design "Shutdown").
  - Test: a state write that fails is logged and the check goes on.

- [x] **T14 — `src/daily-check/daily-check.ts`: per-fic decisions, give-up records and messages** (test `src/daily-check/daily-check.test.ts`). Fake pipeline. Uses T13.
  - The decision order of the design's flow; `onUpdateGaveUp` and `onManualDelivery`; the owner notices through `notify` only (R1.1).
  - Test: equal count, not Completed → nothing, no message (R5.6, R11.1, criterion 10).
  - Test: `n > stored` → `deliverUpdate({from: stored, to: n, replaces: undefined})`; `delivered` → done, no message from the check itself (the pipeline sent it) (R6.1, criterion 8).
  - Test: `n < stored`, not Completed → `deliverUpdate({from: stored, to: n, replaces: follow.remoteFile})`; with no `remoteFile` it is still called with `replaces: undefined`; there is no silent "lower the count" path (R5.8, criterion 22).
  - Test: Completed with `n ≤ stored` → `follows.unfollow`, `completeUnfollowed(title)` sent once, no `deliverUpdate`, no second meta call (R7.1, criterion 11); Completed with `n > stored` → `deliverUpdate`, no unfollow by the check, no extra meta call (R7.2, criterion 12).
  - Test: `gone` → in this order `follows.unfollow`, `pipeline.discardQueued`, `gaveUp` and `remaining` entries dropped, one `noLongerOnAo3(title)` message; the Kindle is never called (R8.1, R8.3, criteria 13 and 29); `unusable` (login, adult check, bad count) → warning only, the follow stays, nothing sent, on several days in a row (R5.5, R8.2, criteria 13 and 24).
  - Test: `failed` http-error or other on fic 2 of 5 → warning with the work id, the fic is unchanged and **not** in `remaining`, fics 3 to 5 are still checked, and it is asked again by the next daily check (R5.9, criterion 23).
  - Test: `in-queue` from `checkMeta` or `deliverUpdate` → done for this check: removed from `remaining`, no retry, no pause; the next daily check asks again (R6.4, criteria 28 and 30).
  - Test: `deliverUpdate` results: `queued{ao3Unreachable:true}` stops the check and leaves the fic out of `remaining` (R6.5, criterion 14); `queued{ao3Unreachable:false}` (Kindle, 403/5xx) goes on with the next fic (R10.1, R6.9, criteria 9 and 26); `failed` goes on (R6.10, criterion 27); `cooling-down` stops.
  - Test: give-up records: `onUpdateGaveUp` persists `gaveUp`; a check reading a count blocked by the record (`n ≤ record` for growth, `n === record` for a replacement) downloads nothing, sends nothing and the fic leaves `remaining`; a higher count (or a different one for a replacement) deletes the record and delivers; `onManualDelivery` deletes it (R6.8, criteria 25 and 27).
  - Test: records of fics no longer followed are dropped when a fresh check begins and when the check unfollows a fic; the record never blocks R7.1 or R8 (R6.8, criterion 25).
  - Test: a fic whose manual link the queue gave up on has no record (no hook call): the next check reads it normally and enqueues an update if it grew (R6.8, criterion 31).
  - Test: a hook firing during a run does not lose either write (serialized state); a `notify` failure is logged and ignored; an `unfollow` write failure is logged, nothing is sent and the fic is skipped (R11.1).
  - Test: every message goes through `notify` (the owner notifier) and nothing else sends (R1.1); no message for a skipped, equal, unusable, interrupted or postponed fic (R11.1).
  - Test: a `DownloadLaunchError` thrown by `checkMeta` is logged at error level and the fic skipped like R5.9; any other throw is treated as an interruption.

- [x] **T15 — Startup wiring: `src/app/daemon.ts`** (test `src/app/daemon.test.ts`). **Shared code.** Uses T3, T12, T14.
  - `createDaemon` logs `configWarnings` at WARN; builds the state store and `DailyCheck` unless `dailyCheckTime` is `undefined`; connects the pipeline hooks with the late binding of `scheduler`; `Daemon.dailyCheck`, `start()` and `stop()`; `DaemonOptions.fetchMeta` and `removeFromKindle`. `src/index.ts` is unchanged.
  - Test: an invalid `dailyCheckTime` → the daemon starts, the WARN names the field and the value, no `DailyCheck` exists, no state file is created, `fetchMeta` is never called even with a due-looking state, and the queue, follows and pipeline work (R2.2, criterion 2).
  - Test: a corrupt `daily-check.json` → the daemon starts, the error log names the backup path, the state is empty, and **no** message is sent to the owner (R4.2, criterion 20).
  - Test: nothing runs before `start()`; `start()` begins the check (polling started, R3.7); `stop()` leaves no timer so the process can exit, and `pollUntilStopped` still calls it in its `finally` (R3.5, feature 2 relaunch fix).
  - Test: the hooks reach the check: a give-up of a check-started item records the count; a manual delivery clears it (R6.8).
  - Test: **every existing test in `src/app/daemon.test.ts`, `follow.e2e.test.ts` and `binaries.test.ts` passes unchanged**; `src/telegram/*.test.ts` pass unchanged (R1.2, criterion 19: no new command, no new button, the Follow/Unfollow taps as before).

- [x] **T16 — End-to-end: `src/app/daily-check.e2e.test.ts`** (as `follow.e2e.test.ts`). Real queue, follows, state and spool over temp files; fake `fetchMeta`, `download`, `upload`, `removeFromKindle`, clock and timers; the bot faked as in `follow.e2e.test.ts`.
  - Test: a grown fic with the Kindle down → enqueued once, the stored count stays 12, the next check skips it (no `fetchMeta` call), the Kindle comes back → one message `I sent you … new chapters …` with the Unfollow button and the count becomes 14 (R6.2, R6.4, R6.7, R10.1, criteria 8, 9, 28, 30).
  - Test: a fic whose update the queue gives up on is not enqueued again at the same count, and is at a higher count; a manual link the queue gave up on is checked normally the next day (R6.8, criteria 25 and 31).
  - Test: a replacement with the Kindle down is enqueued with `replaces`; its retry uploads, deletes the old file once and sends the normal message; the follow's `remoteFile` and count are updated (R5.8, criterion 22).
  - Test: a deleted work with a queue item and spool files clears the item, the spool, the follow and the state, and makes no Kindle call (R8, criterion 29).
  - Test: a 429 on fic 2 of 5, then a restart, then the resume from the stored list (R9, criteria 14 and 15).
  - Test: the owner receives only the messages listed in R11.1 during a full day with all the above (R11.1, criterion 10).

- [x] **T17 — Documentation.** No unit test.
  - `config.example.json`: `dailyCheckTime` (`"12:00"`, UTC), `dailyCheckPauseMs` (`60000`), `dailyCheckStatePath` with defaults (R2.5).
  - `README.md` and `README.es.md`: config table rows for the three fields, `dailyCheckTime` stating that it is **UTC** with the Argentina example (`"12:00"` is 09:00 in Argentina, UTC−3) and that an invalid value disables the check with a warning (R2.5); a "Using it" row for the daily check (one message per updated fic, automatic unfollow of complete or deleted fics, nothing else); a "How it works" step for the meta-only check, the pause and the retry every `deferredRetryMs`; the roadmap (6 = daily check done, 7 = commands).
  - `docs/fanficfare.md`: the meta-only command and its flags, what it prints, and how deleted, login/adult and 429 show up (research §1); the new files (`src/fanfic/meta-check.ts`).
  - `docs/specs/01`–`05` "Out of scope": update the cited feature number if it points to this feature.

## Manual verification (before closing the feature)

Use the real bot, Kindle and AO3, and spend as few AO3 requests as possible (it rate-limits). Stop the daemon before editing `follows.json` or `daily-check.json`; restart with `bookcarrierctl restart`. To force a check **at a chosen UTC time**, compute the time with `date -u +%H:%M`, set `dailyCheckTime` two or three minutes ahead in `~/.bookcarrier/config.json`, delete `daily-check.json` (or set its `lastCheckAt` to yesterday) and restart; to force an **immediate** catch-up, set a time already passed today and delete `daily-check.json`. Use `dailyCheckPauseMs: 5000` so several fics do not take minutes.

- [x] One real meta-only run in an empty folder: `fanficfare <in-progress work URL> -m -j -z --no-output --non-interactive` prints one JSON with `numChapters` as a string and leaves no file (research §1). Once; on a 429, wait. (R5.1, criterion 7)
- [x] Follow two or three real fics (feature 5). Set the check time two minutes ahead in UTC and restart: at that minute the log shows one check, one meta-only run per fic in order about 5 s apart, none after the last, and the owner receives **nothing** when nothing changed (criteria 1, 7, 10).
- [x] Wait past the time (+30 min or restart again): no second check the same UTC day (criteria 1, 6).
- [x] Stop the daemon past the configured time and start it again with `daily-check.json` from yesterday: the check starts at once, once (criterion 4); delete `daily-check.json` with the time already passed: it runs at once and `lastCheckAt` is stored; with the time still ahead it waits (criteria 21, 6). Put the Mac to sleep across the time (sleep a minute before, wake a minute after): the check starts within about 15 minutes after wake, once (criterion 3).
- [x] Change the Mac's time zone in System Settings without restarting, set `dailyCheckTime` to the next UTC minute and restart: it still fires at that UTC time (criterion 1).
- [x] **Grown fic:** edit one followed fic's `chapters` in `follows.json` down by 2 (stopped daemon) and force a check: the fic is downloaded, delivered, and the owner gets one message `I sent you 2 new chapters of “<title>”!!` with an Unfollow button; `follows.json` has the real count; with 1 less, the singular text (criteria 8, 12). The fic is on the Kindle.
- [x] **Kindle asleep:** with the Kindle asleep, repeat the grown fic: the owner gets feature 2's "retrying" message, the check goes on with the next fic, the stored count is unchanged; force a second check: no meta-only run for that fic in the log (skipped, R6.4), nothing enqueued twice; wake the Kindle: the delivery message arrives once (criteria 9, 28, 30).
- [x] **Completed fic:** set a followed fic's stored status to `in-progress` while AO3 shows it Completed with the same chapter count: the check unfollows it and the owner is told it is complete, with no download and no second FanFicFare run in the log (criterion 11); with the stored count 2 lower, the new chapters are delivered and the owner gets one message that it was delivered, is complete and is no longer followed (criterion 12).
- [x] **Fewer chapters (replacement):** raise a followed fic's `chapters` in `follows.json` by 3 and force a check: the current version is delivered, the old file is gone from the Kindle's folder (`ssh … ls`), the new one is there, `follows.json` has the lower real count and a `remoteFile`, and the message is the normal "Delivered … I updated your follow" text, not "new chapters" (criterion 22). Repeat with the Kindle asleep: the update is queued, and the old file is deleted only after the delivery. Repeat with a follow that has no `remoteFile` (delete it from the JSON): the new file is delivered, no delete, a warning in the log.
- [x] **A 429 day:** put a throwaway `fanficfare` wrapper first on the daemon's `PATH` (outside the repo) that prints a 429 traceback on stderr and exits 1; force a check with 3 followed fics: the check stops at the first fic, the log shows one warning, `daily-check.json` keeps all three in `remaining` with a `retryAt` about `deferredRetryMs` ahead, and the owner receives nothing; restore the real binary and set `deferredRetryMs` low (for example 120000): the retry finishes the list and `remaining` empties (criterion 14). Restart in the middle: the retries resume from the stored list (criterion 15). Defer a queue item first (feature 2 deferral) and force a check: no meta-only run, only an info log, retry at the later of the cooldown end and `deferredRetryMs` (criterion 17).
- [x] **A 403/5xx:** with a wrapper that prints `HTTPErrorFFF … (503)` for the meta-only run of one fic, the other fics are still checked, a warning names the work id, nothing is sent, and the next day's check asks again (criterion 23). With a wrapper that fails the **download** with a 503 for a grown fic: it enters the retry queue with feature 2's messages and the check goes on (criterion 26).
- [x] **Login or adult page:** a wrapper that prints `Adult check required…` and exits 0 leaves the follow in place with only a warning, on two forced checks in a row (criterion 24).
- [x] **A deleted work:** with the daemon stopped, add a follow for a work id that does not exist on AO3 (copy a followed entry, change `workId` and `url`) and, optionally, a queue item for the same URL; force a check: the owner is told its title is no longer on AO3 and that the Kindle copy stays, the follow and the queue item (and its spool folder) are gone, nothing was deleted from the Kindle (criteria 13, 29).
- [x] **Give-up records:** set `giveUpAfterMs: 60000` and `retryBackoffMinutes: [1]`, make a grown fic fail at the upload (Kindle off) and wait for the give-up: `daily-check.json` has `gaveUp` with the count; force another check: no download, no enqueue, no message (log only); then lower the record's value in `daily-check.json` by 1 (the same as AO3 reporting one more chapter) and force a check: the record is deleted and the fic is delivered; a manual link given up the same way leaves **no** record and the next check checks it normally (criteria 25, 27, 31).
- [x] **A permanent failure:** point `PATH` to a directory without `fanficfare` for the download of a grown fic only (a wrapper that works for `-m` and fails to launch otherwise is enough): the owner receives the manual-link failure message once, nothing is enqueued, and a second forced check sends nothing (criterion 27).
- [x] **Invalid time:** set `dailyCheckTime` to `"9:00"` and restart: the daemon starts, the log has a WARN naming `dailyCheckTime` and `"9:00"`, the bot answers a manual link normally, and no `fanficfare` process is started by a check (`pgrep` during a minute, and no `daily-check.json` is created); fix it and restart: the check works (criterion 2). Set `dailyCheckPauseMs` to `-1`: the daemon does not start and the error names the field.
- [x] **Corrupt state:** corrupt `daily-check.json` by hand and restart: the daemon starts, `daily-check.json.corrupt-<ts>` exists, the log names it, the owner gets **no** message, and the check behaves as if none had run (criterion 20).
- [x] **A manual link is unchanged:** send an AO3 link while a check runs and while none is due: the same messages and the Follow/Unfollow buttons as before; the manual request waits for the AO3 chain (never two FanFicFare runs at once in the log) (criterion 19, R5.3).
- [x] **Shutdown:** `bookcarrierctl stop` during a pause between fics: the process exits at once with code 0; start it again: the unfinished list resumes. With a second instance polling the same bot (409), the daemon exits with code 1 and launchd relaunches it (no timer keeps it alive).
- [x] Check the log during all of the above: every AO3 request is a meta-only run or a download the check or the owner started, one at a time, and the owner received only the messages listed in R11.1.

## Coverage: acceptance criterion → task

Criterion 5 was removed (no DST in UTC). "M" is a manual verification item.

| Criterion | Tasks                                       |
| --------- | ------------------------------------------- |
| 1         | T4, T13, M (forced check, time zone change) |
| 2         | T3, T15, M (invalid time)                   |
| 3         | T4, T13, M (sleep)                          |
| 4         | T4, T13, M (restart past the time)          |
| 5         | removed                                     |
| 6         | T13, M                                      |
| 7         | T2, T13, M                                  |
| 8         | T9, T11, T14, T16, M                        |
| 9         | T11, T14, T16, M (Kindle asleep)            |
| 10        | T11, T14, T16, M                            |
| 11        | T14, M (completed)                          |
| 12        | T11, T14, M (completed with new chapters)   |
| 13        | T2, T14, M (login page, deleted work)       |
| 14        | T2, T11, T13, T14, T16, M (429 day)         |
| 15        | T13, T16, M                                 |
| 16        | T13                                         |
| 17        | T10, T11, T13, M (deferred queue)           |
| 18        | T13                                         |
| 19        | T10, T11, T15, M                            |
| 20        | T9, T15, M                                  |
| 21        | T4, T13, M                                  |
| 22        | T6, T11, T12, T14, T16, M (replacement)     |
| 23        | T2, T14, M                                  |
| 24        | T2, T14, M                                  |
| 25        | T12, T14, T16, M                            |
| 26        | T11, M                                      |
| 27        | T11, T12, T14, M                            |
| 28        | T10, T11, T14, T16, M                       |
| 29        | T10, T14, T16, M                            |
| 30        | T14, T16, M                                 |
| 31        | T12, T14, T16, M                            |

## Coverage: requirement → task

| Requirement                           | Tasks                                                           |
| ------------------------------------- | --------------------------------------------------------------- |
| R1 (owner only, nothing else changes) | T14 (R1.1), T10, T11, T15 (R1.2), M                             |
| R2 (configuration)                    | T3, T15, T17 (R2.5)                                             |
| R3 (schedule, catch-up)               | T4, T13, T15 (R3.7), M                                          |
| R4 (persisted state)                  | T9, T13, T15                                                    |
| R5 (meta-only check)                  | T1, T2, T10, T13, T14 (R5.5, R5.6, R5.9), T12 and T11 (R5.8), M |
| R6 (new chapters, give-up, failures)  | T7, T9, T10, T11, T12, T14, T16                                 |
| R7 (completed fics)                   | T11, T14, M                                                     |
| R8 (deleted fics)                     | T1, T2, T10, T14, T16, M                                        |
| R9 (429 / network mid-check)          | T1, T13, T14, T16, M                                            |
| R10 (Kindle unreachable)              | T11, T14, T16                                                   |
| R11 (messages)                        | T9 (R11.2), T11, T14, T16                                       |

## Coverage gaps

None found: every requirement R1–R11 and every acceptance criterion (1–31, 5 removed) appears in a task test or a manual item above.
