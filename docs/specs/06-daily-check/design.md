# Design — Feature 6: Daily update check

Implements [requirements.md](./requirements.md); findings in [research.md](./research.md).

> **Status: approved by the owner on 2026-11-28.**
>
> _Changed 2026-11-28 (after the owner's answers to the first draft's questions, `odd/tasks/06-daily-check.md` L7, L8): the check time is **UTC**, so the DST handling, the bisect and the time-zone tests are gone and the due rule is plain arithmetic; the retry queue's give-up on an update download is remembered per chapter count (`gaveUp` in `daily-check.json`, new hooks in the pipeline); the 403/5xx update download is explicit; the open questions are resolved (none remain)._
>
> _Changed 2026-11-28 (after the owner's discussion of R6.4, L12, L13): a fic skipped because of a queue item is removed from `remaining` (done for that check, next look is the next daily check); the loop and state handling say so, and a manual link's give-up records nothing._
>
> _Changed 2026-11-28 (after the owner's review, L10, L11): an invalid `dailyCheckTime` no longer stops the daemon (config warning, the check is not created); R5.8 is now a **replacement** (delete the old Kindle file after the new one is delivered; the follow now remembers the delivered file name; new `removeFromKindle` in the `kindle` context; `lowerChapters` is gone); a fic with a queue item is skipped with no meta-only request; the Completed status is never fetched with an extra run; a deleted work also drops its queue item (new `pipeline.discardQueued`) and state and never touches the Kindle._

## Decisions from the research

- **Meta-only check = 2 requests, one JSON on stdout** (research §1): `fanficfare <canonical url> -m -j -z --no-output --non-interactive`, run in an empty directory from the existing spool. A new runner reads **stdout and exit code**, because the "deleted" and "login/adult" cases are exit 0 with text and no JSON.
- **The wall clock decides, timers only wake us up** (research §2, timer findings; its time-zone and DST findings are no longer used, the owner chose UTC): "is a check due?" is a pure function of `lastCheckAt`, `now` and the configured UTC time. One timer at a time, capped at 15 minutes, so a monotonic-clock stall during sleep delays a check by at most the cap.
- **The time is UTC** (owner: "hora utc mejor", L7, L8; it supersedes L4's local-time recommendation). The default is `"12:00"` UTC, which is **09:00 in Argentina** (UTC−3, no DST at present): the owner's original intent, a morning check, is kept. The owner can change it in the config. Reasoning: a UTC day is always exactly 86 400 000 ms, so there is no nonexistent or repeated time, no `TZ` dependency and no `Date` calendar arithmetic; the cost is that for a zone with DST the local hour would shift twice a year, which does not apply to Argentina.
- **Pause between fics is Bookcarrier's** (research §3): `dailyCheckPauseMs`, 60 s by default, inside the check loop. A 429 stops the whole check.
- **Serialization is the pipeline's chain** (research §3): meta-only runs and update downloads join `createPipeline`'s `exclusive` chain. No second AO3 path exists.
- **A grown fic must not be enqueued twice** (research §3): the pipeline refuses, inside the chain, to start a meta run or a download for a URL that already has a queue item.
- **Timeout counts as network.** A killed run (our `downloadTimeoutMs`) and a `requests` timeout are indistinguishable from AO3 being slow or unreachable. Retrying in 2 h is cheap; skipping would wait 24 h. This is also what R9.1 says ("a network error or a timeout").
- **An invalid `dailyCheckTime` disables the check, it does not stop the daemon** (owner, L10, L11; R2.2). `parseConfig` does not throw for it: it resolves `dailyCheckTime` to `undefined` and adds a message to `ResolvedConfig.configWarnings`; `createDaemon` logs each at WARN and builds no `DailyCheck`, so no FanFicFare request of the check can ever happen. A deliberate exception to the "invalid field stops the start" rule, which still holds for every other field, `dailyCheckPauseMs` included.
- **R5.8 is a replacement, and the Kindle delete is best-effort after the upload** (owner, L10, L11). The previous file is identified by the **file name of the last delivery, stored in the follow** (below). The delete runs **after** the new file was uploaded, and a failed delete (Kindle asleep, permission) only logs a warning and never fails the delivery. Justification, keeping it simple because the owner calls it rare: the upload is the step that can fail transiently and it already has a retry path (the queue item at stage `upload`); if the Kindle is asleep, the upload fails first and the whole update waits in the queue, so no extra state is needed for the delete. Deleting before the upload would risk a Kindle with neither version if the queue then gave up. The worst case of this order is a stale second copy, which is harmless and logged.
- **A fic with a queue item is skipped before any request** (owner, L10; R6.4): `pipeline.checkMeta` returns `in-queue` inside the chain, before `fetchMeta`. The same guard is in `deliverUpdate`. **A skip is "done" for that check** (owner, L13, "Next daily check"): the loop removes the workId from `remaining` like any finished fic, so a skipped fic is never part of the 2 h retry; the next daily check looks at it again, by when the queue's delivery has updated the stored count.
- **The Completed status never costs an extra run** (owner, L10, L11; R7): the meta-only run already returns it (R7.1, no download); for a fic with new chapters the update download's own `--json-meta-file` is what `follows.onDelivered` reads (R7.2). `deliverUpdate` does not call `fetchMeta`.
- **A deleted work clears our own state and never the Kindle** (owner, L10; R8.3): unfollow, `pipeline.discardQueued`, drop `gaveUp`/`remaining`, one message; no call to `removeFromKindle` exists on that path.
- **Unrecognized failures are "other", not "network".** The exact connection-error text was not observed (research §1). If an unknown traceback were treated as network, a persistent 403-like failure would stop the check and hit AO3 every 2 h; treated as "other" it costs one skipped fic until tomorrow. The network patterns are verified once offline (see Testing).

## Decisions on the points the requirements left to design

| Point | Decision |
| --- | --- |
| Where the feature lives | New bounded context `src/daily-check/` (below). |
| Failure classes | `rate-limited` / `network` (stop the check, R9.1) vs `http-error` / `other` (skip the fic, R5.9). |
| `lastCheckAt` and remaining list | `daily-check.json` through `createJsonFileStore`; written when a check starts and after every fic. |
| Due rule | UTC arithmetic: `lastCheckAt < latest scheduled instant ≤ now`; with no state, `lastCheckAt` counts as UTC midnight today. |
| DST | Does not exist: UTC. No DST requirement and no bisect; one test only proves the process time zone is irrelevant. |
| Timer | One `setTimeout`, delay `min(next event − now, 15 min)`, recomputed from `now()` at every wake-up; a wake-up only reads the clock. |
| Queue gives up on an update download | The pipeline reports it through a hook; the check records the AO3 count it tried (`gaveUp[workId]` in `daily-check.json`) and skips that fic until AO3 reports more, or a manual delivery clears it (R6.8). |
| Update download fails with 403/5xx | Enqueued like a manual link (feature 2 backoff and messages); the check continues (R6.9). |
| Messages for a grown fic | `deliveredNewChapters(title, n)` in `src/fanfic/messages.ts`; chosen by the pipeline when the queue item or request carries `updateFrom`. |
| Late delivery with N ≤ 0 | Falls back to feature 5's outcome-based text. |
| Config | `dailyCheckTime` (UTC, default `"12:00"`), `dailyCheckPauseMs`, `dailyCheckStatePath`; the retry delay reuses `deferredRetryMs`. |
| Invalid `dailyCheckTime` | Config warning + no `DailyCheck` (R2.2); every other invalid field still stops the start. |
| Lower count on AO3 (R5.8) | `deliverUpdate` with `replaces` = the follow's stored `remoteFile`; delete after a successful upload, best-effort; normal delivery message. |
| Which file is "the previous one" | `FicMeta.remoteFile` (basename of the delivered EPUB, set by the downloader), kept by `follows`. Unknown (follow stored before this feature) → no delete, warning. |
| Fic with a queue item | Skipped before any request (R6.4). |
| Deleted work (R8) | Unfollow, message, `pipeline.discardQueued(ref)`, drop state; Kindle untouched. |

### Why a new context and not `src/follows/`

- `follows` is a store context (state + rules for follows, no AO3, no scheduling). The check needs the pipeline (`fanfic`), and `fanfic` already imports `follows` (`onDelivered`). Putting the check in `follows` would make `follows ⇄ fanfic` a cycle of `index.ts` imports.
- A new `daily-check` context depends on `fanfic`, `follows` and `shared` and **nothing depends on it** except `app` (wiring). The graph stays acyclic.
- It has its own state file, its own messages (R11.2: "the owning context's `messages.ts`") and its own timer. That is a bounded context by the DDD layout's rule (one folder per concept, public API only through `index.ts`).
- It does **not** import `retry-queue`: the queue is reached only through the pipeline (the pipeline already has it), so `daily-check` never learns about queue items.

## Flow

```
daemon.start() (polling has begun, R3.7)
   │   (dailyCheckTime invalid → no DailyCheck was built, nothing below happens, R2.2)
   ▼
dailyCheck.start() ──► tick()
                         │ now = clock()
                         ├─ due(lastCheckAt, now)? (UTC)  yes ► begin fresh: lastCheckAt = now,
                         │                                 remaining = all followed workIds, retryAt = now,
                         │                                 drop gaveUp records of unfollowed fics ► run()
                         ├─ remaining ≠ [] and retryAt ≤ now? ► run()  (resume, R9)
                         └─ else ► arm ONE timer: min(next schedule, retryAt, now + 15 min)

run()  for each workId in remaining, in order:
   follow gone?                        ─► skip (R9.7)
   pipeline.checkMeta(ref)             ─► (inside the AO3 chain)
     in-queue                          ─► skip entirely, no FanFicFare request of any kind; DONE for this check:
                                          removed from remaining, no retry, next look = next daily check (R6.4)
     cooling-down{until}               ─► STOP, retryAt = max(until, now + deferredRetryMs) (R5.7, R9.5)
     failed rate-limited | network     ─► STOP, retryAt = now + deferredRetryMs; fic stays in remaining (R9.1)
     failed http-error | other         ─► warn, skip (R5.9)
     unusable                          ─► warn, skip (R5.5)
     gone                              ─► follows.unfollow ► pipeline.discardQueued(ref) ► drop gaveUp[workId]
                                          ► message "no longer on AO3" (R8.1, R8.3); the Kindle is NOT touched
     meta n, status
        n > stored, gaveUp[workId] ≥ n ─► info log, nothing else (R6.8)
        n > stored                     ─► clear gaveUp[workId]; pipeline.deliverUpdate(ref, from = stored, to = n) (R6, R7.2);
                                          Completed is read from the download's own metadata, no extra run
              delivered                      ► done (message already sent by the pipeline)
              queued{ao3Unreachable}         ► the fic is the queue's; if ao3Unreachable (429, network, timeout) STOP (R6.5),
                                               else go on: Kindle down (R10.1) or 403/5xx (R6.9)
              failed (permanent, 1st attempt)► owner told once (the manual-link message), gaveUp[workId] = n (R6.10); go on
              in-queue                       ► done, as for checkMeta's in-queue (race only)
              cooling-down                   ► STOP, as above
        n ≤ stored, Completed          ─► follows.unfollow ► message "complete, no longer followed" (R7.1; status from this run)
        n < stored, gaveUp[workId] = n ─► info log, nothing else (R6.8)
        n < stored                     ─► clear gaveUp[workId]; pipeline.deliverUpdate(ref, from = stored, to = n,
                                          replaces = follow.remoteFile) (R5.8): upload, then rm the old file, normal message
        n = stored                     ─► nothing (R5.6)
   remove the workId from remaining, persist
   a request was made and more remain ─► wait dailyCheckPauseMs (not after the last, R5.2)
   after each fic: due(lastCheckAt, now)? ─► discard remaining, begin fresh (R9.3)
end ► remaining = [] (persisted), re-arm the timer

Queue give-up (a retry in the pipeline removes an item started by the check):
   pipeline ─► hook updates.gaveUp({workId, chapters = item.updateTo}) ─► dailyCheck records gaveUp[workId] = chapters
Manual delivery (a delivery not started by the check, including its queue retry):
   pipeline ─► hook updates.deliveredManually(workId) ─► dailyCheck deletes gaveUp[workId]
```

## Layout (DDD)

| Piece | Context / path |
| --- | --- |
| `schedule.ts` (pure time rules), `state.ts` (state file), `daily-check.ts` (scheduler + loop), `messages.ts`, `index.ts` | `src/daily-check/` (new context) |
| `meta-check.ts` (`fetchFicMeta`, the meta-only runner) | `src/fanfic/` |
| `classifyAo3Failure`, `ao3FailureOf`, `isStoryGone`, `isStoryDoesNotExist` | `src/fanfic/failure.ts` |
| `checkMeta`, `deliverUpdate` (new `Pipeline` methods), `deliveredNewChapters` | `src/fanfic/pipeline.ts`, `src/fanfic/messages.ts` |
| `list()` on `Follows`; `remoteFile` kept on followed fics | `src/follows/follows.ts` |
| `FicMeta.remoteFile`, set when the metadata is read next to the EPUB | `src/fanfic/{fic-meta,downloader}.ts` |
| `removeFromKindle` (`ssh … rm -f '<path>'`) | `src/kindle/ssh.ts`, exported by `src/kindle/index.ts` |
| `pipeline.discardQueued`, `PipelineDeps.removeFromKindle`, delete-after-upload | `src/fanfic/pipeline.ts` |
| `QueueItem.updateFrom` / `updateTo` / `replaces`, the same on `EnqueueInput`, their validation | `src/retry-queue/{queue,state}.ts` |
| `PipelineDeps.updates` hooks (`gaveUp`, `deliveredManually`), implemented by `DailyCheck` and wired in `app` | `src/fanfic/pipeline.ts`, `src/app/daemon.ts` |
| `dailyCheckTime`, `dailyCheckPauseMs`, `dailyCheckStatePath`, `ResolvedConfig.configWarnings` | `src/shared/config.ts` |
| Read state, build the check, start/stop | `src/app/daemon.ts` |

Imports: `daily-check` uses `fanfic` (types `Pipeline`, `FicMeta`, `Send`), `follows` and `shared` only through their `index.ts`; it never imports `kindle` or `retry-queue` (the Kindle delete and the queue removal both happen behind `Pipeline`). The pipeline's hooks are plain callbacks in its deps, so `fanfic` never imports `daily-check` (the daemon, which knows both, connects them). `src/fanfic` still never imports grammY. `src/telegram/` and `src/index.ts` do not change: the new-chapters message reuses the existing `DeliveryAction` (`unfollow`), and the signal handlers already call `daemon.stop()`.

## Modules

### `src/fanfic/meta-check.ts` (new)

```ts
export type MetaResult =
  | { kind: "meta"; meta: FicMeta }                     // JSON with a valid numChapters
  | { kind: "gone" }                                    // exit 0, no JSON, "Story does not exist" on stdout
  | { kind: "unusable"; reason: string }                // exit 0, no JSON and not gone (login, adult check), or bad numChapters
  | { kind: "failed"; failure: Ao3FailureKind; detail: string }; // non-zero exit or timeout

export type MetaCheckOptions = { timeoutMs: number; workId: string; fallbackTitle: string };
export function fetchFicMeta(url: string, outDir: string, opts: MetaCheckOptions): Promise<MetaResult>;
```

- Spawns `FANFICFARE_BIN` with `[url, "-m", "-j", "-z", "--no-output", "--non-interactive"]`, `cwd: outDir`, stdin ignored. Collects **stdout** (capped at 1 MiB; more is `unusable`) and the stderr tail (`appendTail`), same timeout/kill pattern as `downloadEpub`. `downloader.ts` is not modified (no drive-by refactor); the small duplication of the spawn boilerplate is accepted.
- Classification, in this order:

| Observed | Result |
| --- | --- |
| Timeout (killed) | `failed`, `network` |
| Exit 0, stdout holds a JSON object (parsed from the first `{`, tolerating leading noise) and `parseFicMeta` accepts it | `meta` |
| Exit 0, JSON but `numChapters` unusable | `unusable("invalid or missing numChapters")` |
| Exit 0, stdout has no `{` at all and matches `isStoryDoesNotExist` | `gone` (_Changed 2026-11-28: was `isStoryGone` on any stdout without parseable JSON, because review finding R3-false-gone-on-unparseable-json showed a live work's JSON body could match_) |
| Exit 0, no JSON, anything else (login, adult check, empty) | `unusable(first line of stdout)`: **never `gone`** (R8.2) |
| Exit ≠ 0, stderr matches `isStoryDoesNotExist` (defensive) | `gone` (_Changed 2026-11-28: a bare `(404)`/`(410)` no longer counts, because review finding R4-stderr-gone-nonzero; a real 404 on exit ≠ 0 is `failed/http-error`_) |
| Exit ≠ 0 otherwise | `failed` with `classifyAo3Failure(stderr + message)` |

- Rejects with `DownloadLaunchError` when the binary cannot be launched (same class as the downloader). A thrown error never becomes `gone`.
- The JSON is checked before the "does not exist" text, so a title containing that phrase cannot be mistaken for a deletion.
- `timeoutMs` reuses `downloadTimeoutMs` (a meta run is ~8 s, but the library's own 429 retries can last minutes). No new config field.

### `src/fanfic/failure.ts` (additions only; `classifyFailure` and `isRateLimited` are untouched)

```ts
export type Ao3FailureKind = "rate-limited" | "network" | "http-error" | "other";
export function classifyAo3Failure(text: string): Ao3FailureKind;
export function ao3FailureOf(err: unknown): Ao3FailureKind;   // DownloadFailedError: timeout → network; exit-code → classifyAo3Failure; anything else → other
export function isStoryGone(text: string): boolean;           // StoryDoesNotExist, "story does not exist", (404), (410), HTTP Error 404/410
export function isStoryDoesNotExist(text: string): boolean;   // strict: only StoryDoesNotExist / "story does not exist"; used by meta-check for `gone`
```

`classifyAo3Failure` checks, in order: **rate-limited** (the existing `RATE_LIMIT_PATTERNS`); **http-error** (`HTTPErrorFFF` / `HTTP Error in FFF … (status)` with a status other than 429, and the permission page "you don't have permission"); **network** (`requests.exceptions.(ConnectionError|Timeout|ConnectTimeout|ReadTimeout|SSLError|ProxyError|ChunkedEncodingError)`, `urllib3.exceptions`, "Max retries exceeded", "Name or service not known", "nodename nor servname", "Temporary failure in name resolution", "Network is unreachable", "Connection reset", "RemoteDisconnected"); otherwise **other**. Only `rate-limited` and `network` stop a check.

### `src/fanfic/pipeline.ts` (extended)

```ts
export type FicRef = { workId: string; url: string };      // url: canonical, as stored by the follow
export type UpdateRequest = FicRef & {
  fromChapters: number;   // stored count
  toChapters: number;     // AO3 count the check read
  replaces?: string;      // R5.8: file name of the previously delivered file to delete after the upload
};

export type MetaCheck =
  | MetaResult
  | { kind: "in-queue" }
  | { kind: "cooling-down"; until: number };

export type UpdateDelivery =
  | { kind: "delivered" }
  | { kind: "queued"; ao3Unreachable: boolean }  // true: download stage failed with rate-limited | network
  | { kind: "failed"; detail: string }           // permanent on the first attempt: nothing enqueued, owner told once, recorded (R6.10)
  | { kind: "in-queue" }
  | { kind: "cooling-down"; until: number };

export type Pipeline = {
  handle(text: string, reply: Send): Promise<void>;          // unchanged
  processDue(due: readonly QueueItem[], notify: Send): Promise<void>; // unchanged
  checkMeta(ref: FicRef & { fallbackTitle: string }): Promise<MetaCheck>;
  deliverUpdate(req: UpdateRequest, notify: Send): Promise<UpdateDelivery>;
  /** R8.3: removes every queue item for this work and its spool files; resolves how many. Never touches the Kindle. */
  discardQueued(ref: FicRef): Promise<number>;
};
```

`PipelineDeps` gains `fetchMeta: typeof fetchFicMeta`, `removeFromKindle: typeof removeFromKindle` (R5.8), `queue` gains `"items"` in its `Pick` (`"remove"` is already there), and an optional pair of hooks:

```ts
updates?: {
  /** The queue removed an item started by the check without delivering it. */
  gaveUp(event: { workId: string; chapters: number }): void;
  /** A fic was delivered by something other than the check (a manual link, or that link's queue retry). */
  deliveredManually(workId: string): void;
};
```

- **How the give-up is observed.** `retry()` already knows every way an item leaves the queue undelivered: `outcome.giveUp` (retry window or the 24 h deferral limit ran out) and the permanent-failure branch (`queue.remove`). In both, if `current.updateTo !== undefined`, it calls `updates.gaveUp({ workId: workIdOf(current.url), chapters: current.updateTo })` after the queue write and after the feature 2 messages, and swallows any error from the hook (logged). `updateTo` is the AO3 count the check read, stored on the item by `deliverUpdate`'s enqueue; it survives `promoteToUpload`, which spreads the item. The hook is a callback in the deps, so `fanfic` imports nothing from `daily-check`, and `daily-check` never touches the queue (DDD rule).
- **How a manual delivery is observed.** After every successful delivery whose request has **no** `updateFrom` (a `handle` request, or a queue retry of an item without `updateFrom`), the pipeline calls `updates.deliveredManually(workId)`; this is the existing `deliveryNotice` call site of each path. Deliveries started by the check do not call it. Deliberately on delivery, not on the request: a manual link that fails leaves the record alone.

- **`discardQueued(ref)`** runs inside `exclusive`: for each `queue.items()` entry whose `url === ref.url` it calls `queue.remove(id)` and `spool.discard(id)` (the pipeline already owns both, so `daily-check` never sees the queue: DDD rule). It is the only way the check removes a queue item, and it is used only for a deleted work (R8.3). It does not call the give-up hook (a deleted work is not a give-up) and never calls `removeFromKindle`. With R6.4's skip, a queue item can exist here only through a race (a manual link enqueued between the guard and the result) or after the queue's own retry hit the same 404 first (then it is already gone); the call is cheap and idempotent.
- **`checkMeta`** runs inside `exclusive`. First, inside the chain: a queue item with `url === ref.url` → `in-queue` (R6.4, no request made); `queue.cooldownUntil()` set → `cooling-down` (R5.7, atomic with the chain: a deferral cannot appear between the check and the request). Otherwise `spool.prepare(id)` → `fetchMeta` → `spool.discard(id)` in a `finally`. A `DownloadLaunchError` is rethrown (the check logs it and skips the fic).
- **`deliverUpdate`** runs inside `exclusive` with the same two guards, then the same download → upload → notice → discard sequence as `handle`, which is **extracted into one internal function** used by both. Differences in "update" mode: no `ack`; no pre-deferral (guard above); the enqueue stores `updateFrom: req.fromChapters`, `updateTo: req.toChapters` and `replaces: req.replaces`; a permanent failure on this first attempt is logged at error level, the spool is cleaned, the owner gets `failureMessage(err, title)` **once, the same text `handle` sends for it**, and the pipeline calls `updates.gaveUp({ workId, chapters: req.toChapters })` itself (R6.10; the same hook as a queue give-up, so `daily-check` has one code path) before returning `failed`; the owner-facing text for a delivery is chosen with `updateFrom`. Transient failures are enqueued and the owner gets the feature 2 messages (`queuedDownload` / `queuedUpload`, R6.7). The result's `ao3Unreachable` is `stage === "download" && ao3FailureOf(err) ∈ {rate-limited, network}`; a Kindle failure (R10.1) or an HTTP-error download failure (403, 5xx, R6.9) returns `false`: the fic is enqueued like a manual link (same backoff, same feature 2 messages, `classifyFailure` unchanged) and the check goes on.
- **Replacing the old file (R5.8)** is one internal step, `deleteReplaced(replaces, newEpubPath)`, called after a successful `deps.upload` in `deliverUpdate` and in `retry()` (which reads `current.replaces`). It does nothing when `replaces` is undefined (every ordinary request) or when `replaces === basename(newEpubPath)` (same name: scp already overwrote the old file, and deleting it would delete the new one). Otherwise it calls `deps.removeFromKindle(join(remotePath, replaces), uploadOptions)`; any error is caught and logged at `warn` with the work id and the file name, and **the delivery stands** (message, `onDelivered`, spool discard, queue removal all proceed). There is no retry and no second queue stage for the delete: if the Kindle was reachable for the upload, a failing delete is rare, and the worst case is a stale second copy. `replaces` is a plain file name: the step refuses (warn, no call) a name that is empty, `.`/`..`, or contains `/` or NUL, so a hand-edited `follows.json` cannot make it reach outside `remotePath`.
- `handle` keeps its exact behavior (R1.2): the extraction must not change any message or call order; its flow tests are the regression guard.
- **Choosing the delivery message** (`deliveryNotice(title, meta, updateFrom?)`, used by `handle`, `deliverUpdate` and `retry`; `retry` passes `current.updateFrom`):

| `onDelivered` outcome | `updateFrom` set and `N = meta.chapters − updateFrom > 0` | otherwise |
| --- | --- | --- |
| `updated` | `deliveredNewChapters(meta.title, N)` + Unfollow button (R6.6) | feature 5 `deliveredFollowUpdated` + Unfollow |
| `completed` | `deliveredCompletedUnfollowed` (one message: delivered, complete, no longer followed, R7.2) | same |
| `offer` / `none` | feature 5 text (`delivered`), `offer` keeps its Follow button | same |

  - **N ≤ 0** also covers every R5.8 replacement (delivered count < `updateFrom`): the owner gets the **normal delivery message** (`deliveredFollowUpdated`, as for any re-delivery of a followed fic), not the new-chapters text, with no special case. **N ≤ 0 on a late delivery** (e.g. the owner sent the link by hand meanwhile, so the stored count already caught up, or AO3 shows fewer chapters now): the feature 5 text is used. It still tells the owner the fic was delivered and the follow updated; "0 new chapters" would be false. `N` is computed from `updateFrom` (the stored count when the check enqueued it), not from the current stored count, which `onDelivered` has just overwritten.
  - The title in the new-chapters message is `meta.title` (FanFicFare's real title), not the file-name title with `_` for accents; `onDelivered` stores the same title.

### `src/fanfic/messages.ts`

`deliveredNewChapters(title, n)`: `I sent you a new chapter of “${title}”!!` for `n === 1`, `I sent you ${n} new chapters of “${title}”!!` otherwise (R6.6, plain text). Tests compare against this function.

### `src/retry-queue/{queue,state}.ts`

- `QueueItem` and `EnqueueInput` gain optional `updateFrom?: number` ("stored chapters when the daily check enqueued this request"), `updateTo?: number` ("the AO3 chapter count the check read") and `replaces?: string` ("file name of the previous Kindle file to delete after the upload", R5.8); `enqueue` copies them; `promoteToUpload` keeps them (it spreads the item).
- `state.ts` accepts a positive safe integer for the two counts and a non-empty string without `/` for `replaces`; any other value is dropped and the item is kept (the pattern of `withValidMeta`). No version bump; old files load unchanged. An item with `updateFrom` but without `updateTo` (never written by this code) simply never reports a give-up.

### `src/fanfic/fic-meta.ts`, `src/fanfic/downloader.ts` (R5.8: which file is the previous one)

- `FicMeta` gains an optional `remoteFile?: string`: the **file name of the EPUB as delivered to the Kindle**. `scp <local> user@host:<remotePath>` keeps the local base name, and FanFicFare names it `<storyId>-<title>.epub`, so it is `basename(result.filePath)`. The downloader's `readMeta` already has `result.filePath`; it adds `remoteFile` to the parsed meta (`parseFicMeta` itself is untouched). The meta already travels with the queue item (`QueueItem.meta`, stage `upload`), so a delivery from the queue knows it too.
- The follow keeps what it was last delivered **under**, not a guess from the current title: the title may have changed on AO3 since, and the old file is named after the old one. `queue/state.ts`'s `isFicMeta` and `follows`'s `parseMeta` accept the optional field (a non-empty string without `/`; anything else is dropped).

### `src/follows/follows.ts`

```ts
export type Follows = {
  /* existing */
  list(): readonly FollowedFic[];                                  // snapshot, in file order (R5.1); each has remoteFile? when known
};
```

- `list()` is synchronous on the in-memory state.
- `onDelivered` copies `meta.remoteFile` into the stored follow on the `updated` branch (`remoteFile: meta.remoteFile ?? existing.remoteFile`); `recent` entries carry it, so `follow()` stores it too. `onDelivered` already overwrites `chapters` with the delivered count, **lower or not**, so R5.8 needs no new method: the stored count follows the delivery (R6.2). There is no `lowerChapters`.
- A follow stored before this feature has no `remoteFile`; its first delivery after the upgrade sets it. Until then a replacement (R5.8) delivers the new file, skips the delete and logs `previous file unknown` (the new name equals the old one in the common case, so scp overwrote it anyway).
- Removal for R7.1 and R8.1 reuses `unfollow(workId)`, whose `{ kind: "unfollowed"; title }` is exactly the stored title the messages need. `onDelivered` is untouched (R6.2, R7.2).

### `src/kindle/ssh.ts` (new `removeFromKindle`)

```ts
export async function removeFromKindle(remoteFilePath: string, target: SshTarget): Promise<void>;
```

- Same shape as `existsOnKindle`, same rules as feature 3 (`shellQuote`, one already-quoted remote command argument, `spawn` without a local shell): `assertKeyUsable` first, then `ssh -p <port> <commonSshArgs> user@host rm -f -- '<path>'` where `<path>` goes through `shellQuote`, so a name with `'`, `$`, spaces or newlines reaches the Kindle's shell byte for byte. `rm -f` (not `-r`, no globbing: the path is quoted) removes exactly one file and succeeds when it is already gone (idempotent: a re-run after a retry is harmless).
- Resolves on exit 0. Rejects with `UploadConfigError` (key unusable, `ssh` missing) or `UploadFailedError` (any other exit, signal, or `timeoutMs`), as `existsOnKindle` does. The pipeline treats every rejection the same way: warn and go on (R5.8).
- The caller builds the path as `remotePath` (adding a `/` if missing) + file name; the file-name guard lives in the pipeline step (above), because it is the pipeline that reads the name from state.

### `src/daily-check/schedule.ts` (pure, UTC)

```ts
export type TimeOfDay = { hour: number; minute: number };
export const DAY_MS = 86_400_000;
export function parseTimeOfDay(text: string): TimeOfDay;                      // text already validated by the config
export function latestScheduledAtOrBefore(now: number, time: TimeOfDay): number;
export function nextScheduledAfter(now: number, time: TimeOfDay): number;
export function isDue(lastCheckAt: number | undefined, now: number, time: TimeOfDay): boolean;
```

Everything is integer arithmetic on epoch ms; no `Date` calendar methods, no time zone. `startOfUtcDay(now) = now − (now mod DAY_MS)`; `todayAt = startOfUtcDay(now) + (hour·60 + minute)·60 000`.

- `latestScheduledAtOrBefore(now)`: `todayAt` if ≤ `now`, else `todayAt − DAY_MS`. `nextScheduledAfter(now)`: `todayAt` if > `now`, else `todayAt + DAY_MS`.
- `isDue(last, now, time)`: `effectiveLast = last ?? startOfUtcDay(now)`; due when `effectiveLast < latestScheduledAtOrBefore(now)`.
  - No state, time not yet passed today: the latest instant is yesterday's, before UTC midnight → not due, waits (criterion 21). Time already passed: due at once (R3.4, R4.3).
  - A check missed near midnight UTC (e.g. `"23:30"`, daemon down until 00:10 UTC) is still caught up, because yesterday's instant is later than `lastCheckAt`.
  - `lastCheckAt` is set when a check **starts**, so the comparison is itself the once-per-UTC-day guard (R3.2, R3.3, R4.4); there are no date strings.
- **There is no DST handling**: a UTC day is always `DAY_MS` (JS epoch time ignores leap seconds), so a time never does not exist and never occurs twice. The process's time zone is irrelevant (R3.1); a test sets `process.env.TZ` to a DST zone to prove it.

### `src/daily-check/state.ts`

```ts
export type DailyCheckState = {
  version: 1;
  lastCheckAt?: number;     // epoch ms the last check STARTED (R4.1, R4.4)
  remaining: string[];      // work ids still to check, in order (R9.1)
  retryAt?: number;         // epoch ms of the next attempt over `remaining`
  gaveUp: Record<string, number>; // workId → AO3 chapter count the queue gave up delivering (R6.8)
};
export function emptyDailyCheckState(): DailyCheckState;
export function parseDailyCheckState(raw: unknown): DailyCheckState | undefined; // wrong version / bad field → corrupt
export type DailyCheckStore = JsonFileStore<DailyCheckState>;
```

Built with `createJsonFileStore(config.dailyCheckStatePath, parseDailyCheckState, emptyDailyCheckState)`: atomic write, version check, `<path>.corrupt-<ts>` backup, empty state (R4.2). `remaining` holds work ids, not URLs: each is resolved against `follows.list()` when its turn comes (R9.7). `retryAt` is present exactly when `remaining` is not empty. `gaveUp` keys are work ids (digits) and values positive safe integers; a missing `gaveUp` parses as `{}` (a file written before this field existed loads unchanged, no version bump: the feature is unreleased), a malformed one is corrupt. Records live here, keyed by work id, because they belong to the check's memory and not to the follow or the queue: the queue item is gone by definition once it gave up.

### `src/daily-check/daily-check.ts`

```ts
export type DailyCheckDeps = {
  follows: Pick<Follows, "list" | "unfollow">;
  pipeline: Pick<Pipeline, "checkMeta" | "deliverUpdate" | "discardQueued">;
  notify: Send;                         // the owner notifier (R1.1)
  store: DailyCheckStore;
  initial: DailyCheckState;
  time: TimeOfDay;                      // from config.dailyCheckTime
  pauseMs: number;                      // config.dailyCheckPauseMs
  retryMs: number;                      // config.deferredRetryMs (R2.6)
  logger: Logger;
  now?: () => number;                   // defaults to Date.now
};

export type DailyCheck = {
  /** Call once polling has started (R3.7): catches up if due, resumes a remaining list, arms the timer. */
  start(): void;
  /** Clears the timer and any pause for good (shutdown). */
  stop(): void;
  /** Pipeline hook (R6.8): the queue gave up on an update the check started; records the count. */
  onUpdateGaveUp(event: { workId: string; chapters: number }): void;
  /** Pipeline hook (R6.8): a manual delivery of this fic; clears its record. */
  onManualDelivery(workId: string): void;
  /** Epoch ms the armed timer fires at, `undefined` when none. For tests and logs. */
  nextWakeAt(): number | undefined;
};
export function createDailyCheck(deps: DailyCheckDeps): DailyCheck;
export const WAKE_CAP_MS = 15 * 60_000;
```

**Timer.** One `setTimeout`, never `setInterval`, as in `createScheduler`. After each tick (and after a run ends): `delay = min(nextEvent − now(), WAKE_CAP_MS)`, with `nextEvent = min(nextScheduledAfter(now), retryAt if remaining ≠ [])`, clamped to ≥ 0 and under 2³¹−1. At wake-up everything is recomputed from `now()`. While a run is in progress no wake-up timer is armed (only the pause below), so there is never more than one timer. Cost while idle: at most 96 wake-ups a day that only read the clock and compare numbers: no request to AO3 and no file I/O (R3.5, R9.2); with an empty `remaining` no retry is scheduled at all. A monotonic-clock stall during sleep delays the check by at most 15 minutes after wake.

**Run loop (`run`).** Never overlaps itself (`running` flag; a wake-up during a run does nothing, the run re-arms when it ends). Per fic: the flow above. Details:

- **Begin fresh**: `lastCheckAt = now`, `remaining = follows.list().map(workId)`, `retryAt = now`; the state is written **before** the first request, so a restart in the middle does not repeat the check (criterion 6) but resumes it (R4.4, R9.4: `retryAt ≤ now` → resume at once). With no followed fics the run ends immediately, persists, and sends nothing (R3.6).
- **Resume** (`retryAt ≤ now`, not due): the same loop over the persisted list, without touching `lastCheckAt`.
- **State writes are serialized.** The run loop and the two hooks (which can fire from the queue's timer while a run is in progress) change the state through one internal promise chain, so a write never starts from a stale copy.
- **Give-up records (R6.8).** Before `deliverUpdate`, a record that blocks the count skips the delivery (info log, nothing sent, the fic leaves `remaining`): for a grown fic (`n > stored`) the record blocks while `n ≤ record`; for a replacement (`n < stored`, R5.8) it blocks only `n === record`. Otherwise the check proceeds and **deletes** the record, so the outcome of the new attempt decides (a new give-up writes the new count; a delivery leaves none). `onUpdateGaveUp` sets `gaveUp[workId] = chapters`; `onManualDelivery` deletes it; both persist and swallow write errors (logged). Records of fics that are no longer followed are dropped when a fresh check begins and when the check itself unfollows a fic. The record does not change R7.1 or R8: they are decided before it is consulted; a deleted work drops its record (R8.3).
- **After every fic** the workId is removed from `remaining` and the state is written, so the file always says what is left, including after a crash or a stop. A write failure is logged at error level and does not stop the check (memory is ahead of the file, as in the queue); the cost is a possible repeat after a restart.
- **Stop (interruption)**: `retryAt = now + retryMs`, or `max(until, now + retryMs)` for `cooling-down` (R5.7, R9.5: the later of the cooldown end and `deferredRetryMs` after the postponed attempt). `remaining` keeps the failed fic first (R9.1). For `deliverUpdate` with `ao3Unreachable` the fic is **not** in `remaining` (it is the queue's, R6.5). Logging: `warn` once per interruption for 429 / network (R9.6); `info` for a postponement by the cooldown (R9.5, silent even for 24 h). Nothing is sent to the owner.
- **New day while running (R9.3)**: after each fic, `isDue(lastCheckAt, now)`; if true, the old `remaining` is discarded and a fresh check begins. The fic in flight has already finished, because the check happens between fics (the pause is not interrupted).
- **Skips leave no trace in `remaining`.** Every outcome that is not a Stop (a Stop is `cooling-down`, 429/network/timeout, or `ao3Unreachable`) removes the workId from `remaining` and persists: finished, skipped (`in-queue`, R5.5, R5.9, `unusable`, unfollowed, give-up record), replaced, unfollowed. Only a Stop keeps work ids: the failing fic and the ones after it (R9.1). So `remaining` and the 2 h retry only ever contain fics the check did not get to look at, never fics it deliberately skipped.
- **Give-up records come only from the hook, and the hook fires only for items with `updateTo`**, which only `deliverUpdate` sets. A manual link's item has no `updateTo`, so its give-up calls nothing (R6.8, L13).
- **Pause (R5.2)**: after a fic that made an AO3 request, if `remaining` is not empty, wait `pauseMs` with a cancellable `setTimeout`. Skipped fics that made no request (unfollowed, in-queue, cooling) do not pause. `stop()` clears the pause timer and resolves the wait, and the loop exits without another request.
- **Deleted work (R8.1, R8.3)**, in this order: `follows.unfollow(workId)` (the stored title comes back); `pipeline.discardQueued(ref)` (queue items and spool files; an error is logged and does not stop the rest); delete `gaveUp[workId]`; the workId leaves `remaining` like after any fic; then the message. No Kindle call exists on this path.
- **Replacement (R5.8)**: the request is built from the follow: `replaces = fic.remoteFile`. `deliverUpdate`'s results are handled exactly as for a grown fic (delivered, queued with or without `ao3Unreachable`, failed, in-queue, cooling-down).
- **Unfollow messages**: after `follows.unfollow` returns `unfollowed`, send `dailyCheckMessages.noLongerOnAo3(title)` (R8.1) or `dailyCheckMessages.completeUnfollowed(title)` (R7.1) with `notify` (plain text, no button). A send failure is logged and ignored, as the pipeline's `safely`; the follow is already removed. A write failure in `unfollow` is logged at error level and the fic is skipped (checked again tomorrow, nothing sent). `not-followed` (race with a tap) → nothing.
- **Unexpected error** in the loop (a thrown error, for example `DownloadLaunchError` from `checkMeta`): a launch error is logged at error level and the fic skipped like R5.9; any other throw is logged and treated as an interruption (`retryAt = now + retryMs`). A tick never throws (a persistent failure cannot spin: the next wake-up is at least 60 s later, as in the queue scheduler).

### `src/daily-check/messages.ts`

Plain text, no `parse_mode` (R11.2), wording fixed in implementation; tests compare against these functions:

- `completeUnfollowed(title)`: `“<title>” is complete, so I'm no longer following it.` (R7.1)
- `noLongerOnAo3(title)`: `“<title>” is no longer on AO3, so I'm no longer following it. The copy on your Kindle stays.` (R8.1, R8.3)

The delivery texts (`deliveredNewChapters`, `deliveredCompletedUnfollowed`) stay in `src/fanfic/messages.ts` because the pipeline sends them. `src/daily-check/index.ts` exports `createDailyCheck`, `parseTimeOfDay`, `emptyDailyCheckState`, `parseDailyCheckState`, types, and `messages as dailyCheckMessages`.

### `src/shared/config.ts`

| Field | Default | Validation |
| --- | --- | --- |
| `dailyCheckTime` | `"12:00"` (UTC; 09:00 in Argentina) | string matching `^([01]\d\|2[0-3]):[0-5]\d$`; anything else (`"9:00"`, `"24:00"`, `"09:60"`, a number) is **not** a `ConfigError`: `dailyCheckTime` resolves to `undefined` and `configWarnings` gets `"dailyCheckTime" is invalid (got "9:00"; expected "HH:MM" in UTC, 00:00 to 23:59): the daily check is disabled until the config is fixed and the daemon restarted` (value printed with `JSON.stringify`) (R2.1, R2.2) |
| `dailyCheckPauseMs` | `60000` | non-negative integer (new helper `optionalNonNegativeInt`; `0` allowed); error names the field (R2.3) |
| `dailyCheckStatePath` | `~/.bookcarrier/daily-check.json` | `optionalString` + `expandHome`, like `followsPath` (R2.4) |

`ResolvedConfig` changes shape for this one field: `dailyCheckTime: string | undefined` and `configWarnings: readonly string[]` (`Omit<Required<Config>, …>` excludes `dailyCheckTime`). `parseConfig` stays pure (no logging); the daemon logs the warnings. `dailyCheckPauseMs` and `dailyCheckStatePath` keep the usual rule (an invalid value is a `ConfigError`). `shared` must not import contexts, so the regex lives in `config.ts`; `parseTimeOfDay` in `daily-check` splits the already-validated string. The three keys join `Config`, `OptionalKey` and `CONFIG_DEFAULTS`. `deferredRetryMs` is reused for the retry delay (R2.6). `config.example.json` and the README table (EN/ES) document the fields (R2.5), including that an invalid time disables the check with a warning; the `dailyCheckTime` entry says the time is **UTC** and gives the Argentina example (`"12:00"` = 09:00 in Argentina, UTC−3; for another zone add or subtract its offset). The README example block uses the default.

### `src/app/daemon.ts`

- `createDaemon` first logs every `config.configWarnings` entry at WARN (R2.2: the invalid `dailyCheckTime` and its value). When `config.dailyCheckTime` is `undefined` it builds **no** `DailyCheck`: it does not read or write the state file, `Daemon.dailyCheck` is `undefined`, the pipeline hooks are no-ops, and `start()` logs once at info that the daily check is disabled. Everything else starts as usual.
- Otherwise it reads the check's state next to the follows state: a `corruptBackup` is logged at error level naming the backup path, and the daemon starts with an empty state. The owner is **not** messaged (a corrupt state file is not among the messages R11.1 allows; AC 20 asks only for a log).
- The pipeline needs the check's hooks and the check needs the pipeline, so the daemon uses the same late binding as `scheduler`: `let dailyCheck: DailyCheck | undefined`, the pipeline gets `updates: { gaveUp: (e) => dailyCheck?.onUpdateGaveUp(e), deliveredManually: (id) => dailyCheck?.onManualDelivery(id) }`, then `dailyCheck = createDailyCheck({ follows, pipeline, notify, store, initial, time: parseTimeOfDay(config.dailyCheckTime), pauseMs, retryMs: config.deferredRetryMs, logger })`. A hook fired before the assignment (impossible: nothing runs before `start()`) would be a no-op.
- `Daemon` gains `dailyCheck: DailyCheck | undefined`. `start()` calls `dailyCheck?.start()` after `timer.reschedule()`; it runs only when `pollUntilStopped`'s `onStart` calls `daemon.start()`, i.e. once the bot can send (R3.7). `stop()` calls `dailyCheck?.stop()` as well.
- Shutdown: `pollUntilStopped` already calls `daemon.stop()` in a `finally`, and the signal handlers call it too. With both timers cleared (wake-up and pause), nothing holds the event loop after a polling failure, so the process exits with code 1 and launchd relaunches it, the same fix as feature 2.
- `DaemonOptions` gains `fetchMeta?: PipelineDeps["fetchMeta"]` (default `fetchFicMeta`) and `removeFromKindle?: PipelineDeps["removeFromKindle"]` (default the kindle context's) so tests inject fakes. `src/index.ts` is unchanged.

## Interaction with the other features

- **Feature 1/2/5 behavior (R1.2):** `handle`, `processDue` and the Follow/Unfollow buttons keep their texts and call order. The only shared-code changes are the extraction inside `pipeline.ts`, the extra `Pick` key, one optional queue field, and `deliveryNotice` gaining an optional argument that is `undefined` for every existing caller.
- **Rate-limit deferral:** the check never starts an AO3 request while `queue.cooldownUntil()` is set (guard inside the chain), and postpones as above. An item on the short backoff ladder (not yet deferred) does not block the check, as R5.7 says.
- **Feature 3 (documents):** `removeFromKindle` is new and used only by the R5.8 step; documents, overwrite confirmation and `existsOnKindle` are untouched.
- **Queue give-up (R6.8):** the stored count stays unchanged after a give-up (R6.2), but the check no longer enqueues the same count again: `gaveUp` holds it until AO3 reports more or a manual delivery clears it. The owner already got feature 2's give-up message once; the check adds none.

## Error handling, summarized

| Failure | Effect |
| --- | --- |
| Config `dailyCheckPauseMs` / `dailyCheckStatePath` invalid | Does not start, error names the field (R2.3, R2.4) |
| Config `dailyCheckTime` invalid | **Starts**; WARN names the field and the value; no `DailyCheck`, no FanFicFare request from the check (R2.2) |
| State file missing | Empty state: runs at once if today's time passed, else waits (R4.3) |
| State file corrupt | Moved to `.corrupt-<ts>`, error logged, empty state, daemon starts, no message (R4.2) |
| State write fails | Error logged; the check goes on; in-memory state is ahead of the file |
| `checkMeta` → `cooling-down` | Stop, `retryAt = max(until, now + deferredRetryMs)`, info log, no message (R5.7, R9.5) |
| `checkMeta` → `failed` rate-limited / network / timeout | Stop, remaining kept incl. the fic, warn once, no message (R9.1, R9.6) |
| `checkMeta` → `failed` http-error / other | Warn with work id, fic unchanged, next fic, checked again tomorrow (R5.9) |
| `checkMeta` → `unusable` (login, adult, bad `numChapters`) | Warn, fic unchanged, no message, however many days (R5.5, criterion 24) |
| `checkMeta` → `gone` | Unfollow, `discardQueued`, drop `gaveUp`/`remaining`, message; the Kindle file stays (R8.1, R8.3); a login page or 403 never gets here (R8.2) |
| `discardQueued` fails | Error logged; the rest of the deleted-work steps still run |
| `checkMeta` → `in-queue` | Skipped entirely, no FanFicFare request of any kind; removed from `remaining` (done for this check, never retried at 2 h); looked at again by the next daily check (R6.4) |
| The queue gives up on a manual link's download | Feature 2's message once; **no** `gaveUp` record (the item has no `updateTo`); the next check reads the fic normally and enqueues an update if it grew (R6.8) |
| Replacement (R5.8): upload fails (Kindle asleep) | The update is enqueued at stage `upload` with `replaces`; the delete runs after its delivery from the queue |
| Replacement: delete fails, previous file unknown, or `replaces` unsafe | Warning logged; the new file is delivered anyway; nothing else (R5.8) |
| Replacement: new file has the same name as the old one | No delete (scp overwrote it) |
| Fic unfollowed while in `remaining` | Skipped (R9.7) |
| `deliverUpdate`: Kindle unreachable | Enqueued by the pipeline with `updateFrom`; feature 2 messages; check continues (R10.1, R6.3) |
| `deliverUpdate`: download fails with 429 / network | Enqueued; the check stops; the fic is the queue's, the rest stays in `remaining` (R6.5) |
| `deliverUpdate`: download fails with HTTP 403/5xx | Enqueued by the retry queue like a manual link (backoff and messages); the check continues (R6.9) |
| Queue gives up on an update (window or 24 h limit ran out, or a permanent failure on a retry) | Feature 2's message once; the check records `gaveUp[workId] = updateTo` and skips that count from then on (R6.8) |
| Check reads a count ≤ the `gaveUp` record | Info log, nothing downloaded or sent (R6.8) |
| Check reads a count > the record | Record deleted, delivered as R6.1 |
| Manual delivery of the fic | Record deleted (R6.8) |
| `gaveUp` hook or write fails | Error logged; the worst case is one extra attempt after a restart |
| `deliverUpdate`: permanent failure on the first attempt (FanFicFare cannot be launched, empty EPUB, Kindle key error) | Error logged, spool cleaned, the owner gets the manual-link message once, `gaveUp[workId] = updateTo`, the check continues (R6.10); not asked again until AO3 reports more or a manual delivery clears it |
| `checkMeta` cannot launch FanFicFare | Error logged, fic skipped, nothing sent (no download was started, so R6.10 does not apply) |
| `onDelivered` write fails | As feature 5: error logged, plain `delivered` text without button |
| `unfollow` write fails | Error logged, nothing sent, fic skipped until tomorrow |
| Telegram send fails | Warning logged, ignored |
| `fanficfare` cannot be launched | Error logged, fic skipped (the startup binaries check already warns) |
| Unexpected throw in the loop | Error logged, treated as an interruption (retry in `deferredRetryMs`) |
| Unfollow / Follow taps, non-owner | Unchanged (feature 5); the check sends only to the owner (R1.1) |

## Testing approach

No test touches AO3 or FanFicFare: fake `fetchMeta`, `download`, `upload`, a real queue over a temp dir, fake `Follows` or `createFollows` over a temp store, and a fake `now` plus Vitest fake timers. The schedule tests need no zone; one test sets `process.env.TZ` to a DST zone (and restores it in teardown) to prove it does not matter. Scratch dirs come from `mkdtemp` and are removed in teardown.

- `src/daily-check/schedule.test.ts` (pure, UTC): `parseTimeOfDay`; `isDue` at 12:00 vs 12:30 UTC the same day (criterion 1); slept 23:00→15:00 UTC (3); down at 12:00, start 13:00, ran / not ran today (4); no state, passed → due, not passed → not due (21); missed `"23:30"` caught up at 00:10 UTC; `nextScheduledAfter` across midnight UTC; the results are identical with `process.env.TZ` set to `America/New_York` and to `America/Argentina/Buenos_Aires` and across 2026-03-08 and 2026-11-01 (criterion 1, last clause; there is no DST case, criterion 5 was removed).
- `src/kindle/ssh.test.ts` (as the `existsOnKindle` tests): `removeFromKindle` runs `ssh -p <port> … rm -f -- '<path>'` as ONE quoted argument; a name with `'`, `$`, spaces and a newline is quoted byte for byte; exit 0 resolves; exit 1 and 255, a signal and a timeout reject with `UploadFailedError`; an unusable key or a missing `ssh` reject with `UploadConfigError` and launch nothing; no `-r` and no glob ever appear.
- `src/daily-check/state.test.ts`: parse round trip (with and without `gaveUp`); wrong version, bad `remaining`, bad `retryAt`, bad `gaveUp` (non-digit key, zero, fraction) → corrupt; the store sets a corrupt file aside and returns the empty state (20).
- `src/daily-check/daily-check.test.ts` (fake clock/timers, fake pipeline): replacement (22): `n < stored` calls `deliverUpdate` with `replaces = fic.remoteFile`, `fromChapters = stored`, `toChapters = n`, never `lowerChapters` (it does not exist); a record equal to `n` blocks it, a different `n` does not; deleted work (29): `unfollow`, then `discardQueued`, `gaveUp` and `remaining` cleared, one message ending with the Kindle note, and the fake pipeline's Kindle remover is never called; `in-queue` from `checkMeta` → no further call, no message (28); one run at the time and none at +30 min (1); the timer is armed once, never two (R3.5); a `now` jump of 10 h without the timer firing makes the next cap wake-up start the check (3); startup catch-up and resume (4, 6, 15, 21); persisted `lastCheckAt` written before the first request, so a restart does not repeat (6); every fic checked in order, pause of `pauseMs` between and none after the last, none after a skipped no-request fic (7); no message when nothing changed (10); `unfollow` + message for Completed with n ≤ stored (11), gone (13), login/unusable keeps the follow (13, 24); 429 / network on fic 2 of 5 → stop, remaining `[2..5]`, `retryAt = now + retryMs`, no message, then retries every `retryMs` until done (14); resume after restart (15); new day discards the old list and the in-flight fic finishes first (16); `cooling-down` → no request, `retryAt = max(until, now + retryMs)`, no message even for 24 h (17); unfollowed-while-waiting skipped (18); http-error/other skipped, fics 3–5 still checked, checked again next day (23); give-up records (25): `onUpdateGaveUp` persists `gaveUp`; a check reading the same count downloads nothing and sends nothing; a higher count delivers and deletes the record; `onManualDelivery` deletes it; records of unfollowed fics are dropped at the next fresh check and when the check unfollows; the record does not block R5.8 / R7.1 / R8; a hook firing during a run does not lose either write (serialized state); `stop()` clears both timers and ends the loop with no further call; no followed fics → no call, no message (R3.6); an empty-state `remaining` does no periodic work beyond the schedule wake-up.
- `src/fanfic/downloader.test.ts` (extended): `meta.remoteFile` is `basename(filePath)`, including a title with accents replaced by `_`; unchanged results otherwise.
- `src/fanfic/meta-check.test.ts` (fake `spawn` or a tiny script as the binary): arguments are exactly `-m -j -z --no-output --non-interactive`; JSON with `numChapters` `"1,204"` → meta; exit 0 + `Story does not exist: (…)` → `gone`; exit 0 + `Adult check required…` / `Login Failed…` / empty → `unusable`, **not** `gone`; JSON containing the phrase in its title → `meta`; exit 1 with a 429 traceback → `rate-limited`; with `HTTPErrorFFF … (403)` / `(503)` → `http-error`; connection error → `network`; unknown traceback → `other`; timeout → `network`; launch failure rejects with `DownloadLaunchError`.
- `src/fanfic/failure.test.ts`: `classifyAo3Failure`, `ao3FailureOf`, `isStoryGone` tables. One-off, outside the suite: capture the real stderr of a connection failure by running `fanficfare` on a canonical URL **with the network off** (no request leaves the machine) and use it as a fixture for the `network` patterns. The existing `classifyFailure` / `isRateLimited` tests run unchanged (PRESERVE).
- `src/fanfic/pipeline.test.ts`: `checkMeta` and `deliverUpdate` join the chain (a manual `handle` and a check never overlap, using deferred promises); `in-queue` / `cooling-down` make no `fetchMeta` or `download` call; spool cleaned after a meta run; `deliverUpdate` happy path sends one message `deliveredNewChapters` with the Unfollow action for N = 1 and N = 2 (8); no `ack`; Kindle failure → enqueued with `updateFrom`, feature 2 text, `queued{ao3Unreachable:false}` (9, 10); download 429 / network / timeout → `queued{ao3Unreachable:true}`; download 403 and 5xx → enqueued with the usual messages, `queued{ao3Unreachable:false}` (26); a queue retry that gives up (window and deferral limit) and one removed for a permanent failure each call `updates.gaveUp` with `updateTo`, and a plain manual item does not; a successful `handle` and a successful retry of an item without `updateFrom` call `updates.deliveredManually`, a check delivery does not; late delivery from `retry()` sends the new-chapters text (9); N ≤ 0 falls back to feature 5's text; Completed final chapters → the single `deliveredCompletedUnfollowed` (12); permanent failure on the first attempt → exactly one `failureMessage` text (the same one `handle` sends for that error), `updates.gaveUp` called with `toChapters`, spool cleaned, `failed` (27). `checkMeta` and `deliverUpdate` return `in-queue` with no `fetchMeta`/`download` call when an item with that URL exists (28); `deliverUpdate` makes no `fetchMeta` call, and a Completed download completes the follow from its own metadata (7.2, 12); replacement (22): after a successful upload `removeFromKindle` is called once with `remotePath` + `replaces` and the upload options; not called when `replaces` is undefined or equals the new file name; a failing delete logs a warning and the delivery still sends the normal `deliveredFollowUpdated` text, calls `onDelivered`, removes the queue item and cleans the spool; an upload failure enqueues with `replaces` and the delete happens only after the retry's upload; an unsafe `replaces` (`../x`, `a/b`, empty) is refused with a warning; `discardQueued` removes only the items with that URL, discards their spool and calls neither the give-up hook nor `removeFromKindle`. PRESERVE: existing `handle`/`processDue` flow tests unchanged, plus one test that a manual link for a followed fic still gets feature 5's text (19).
- `src/retry-queue/{queue,state}.test.ts`: an item with `updateFrom`, `updateTo` and `replaces` round-trips and survives `promoteToUpload`; a pre-feature item without them loads; an invalid value is dropped and the item kept.
- `src/follows/follows.test.ts`: `list()` order; `onDelivered` stores and updates `remoteFile` (a delivery without one keeps the old), lowers the count when the delivered count is lower (R5.8), `follow()` from `recent` keeps `remoteFile`; a follow without `remoteFile` (pre-feature file) loads; a failed write leaves memory unchanged; calls are serialized with the other mutations.
- `src/shared/config.test.ts`: defaults; `"9:00"`, `"24:00"`, `"09:60"`, `930`, `""` **do not throw**: `dailyCheckTime` is `undefined` and `configWarnings` names `dailyCheckTime` and the printed value (2); a valid value has no warning; another invalid field next to an invalid time still throws `ConfigError` for the other field; default `"12:00"`; `dailyCheckPauseMs` `0` accepted, `-1`, `1.5`, `"60"` rejected; `dailyCheckStatePath` default and `~` expansion.
- `src/app/daemon.test.ts` and a new `src/app/daily-check.e2e.test.ts` (as `follow.e2e.test.ts`): an invalid `dailyCheckTime` logs the WARN naming field and value, builds no `DailyCheck`, creates no state file, makes no `fetchMeta` call even with a due-looking state, and the bot, queue and follows still work (2); nothing runs before `start()`; `start()` runs the check; `stop()` leaves no timer so the process can exit; a corrupt state file is set aside, logged, and no message is sent; a full flow with real queue and follows over temp files: grown fic with the Kindle down → enqueued once, next check skips it, Kindle back → one message; and a fic whose update the queue gives up on is not enqueued again at the same count but is at a higher one; a replacement with the Kindle down is enqueued with `replaces`, the retry uploads, deletes the old file once and sends the normal message; a deleted work with a queue item clears the item, its spool and the state and makes no Kindle call.

## What this design deliberately leaves out

- On-demand checks, changing the time from Telegram, a summary message, a per-fic schedule (out of scope in the requirements).
- A second path to AO3 or a lock outside the pipeline's chain.
- A native wake-from-sleep notification, `launchd` calendar jobs, or `unref`-ing timers (research §2).
- A config field for the 15-minute wake-up cap or for the meta-run timeout (`WAKE_CAP_MS` is a constant; `downloadTimeoutMs` is reused).
- Notifying the owner of a corrupt `daily-check.json`, an interruption, a postponement or a skipped fic.
- Moving the follows or the check state to SQLite (principles: only if it grows).
- Any daylight-saving or time-zone logic (the time is UTC).
- Deleting the previous file when a **grown** fic changes its file name (only R5.8's replacement deletes), and any Kindle delete for a completed or deleted fic.
- A retry or a queue stage for the R5.8 delete, and a guard against a count that AO3 shows lower only for a moment (the owner accepted the replacement for this rare case; the next check heals it).
- A message to the owner when the check skips a fic because of a give-up record (log only).

## Questions for the owner

None open. Answered on 2026-11-28 (L7, L8, L9, L10, L11) and applied above: the DST gap (UTC chosen), the repeat of a given-up update (remembered per count), the 403/5xx update download, a permanent failure on the first attempt of a check-started download, and the owner's review (invalid check time = warning, replacement for a lower count, queue skip without a request, Completed without an extra run, deleted work cleans our state and not the Kindle).

## Requirements reworded by the owner's answers

R6.5, R3.5 and R9.2 were reworded as proposed in the first draft; R3.3 became "once per UTC day"; R6.8 and R11.1 were extended and R6.10 added for the permanent-failure answer; after the review R2.2, R5.8, R6.4, R7.1, R7.2, R8.1/R8.3 (new), R6.8, R11.1 and R2.5 changed (see their notes). No further rewording is proposed.
