# Research — Feature 6: Daily update check

Findings behind the decisions in [requirements.md](./requirements.md). Everything here was read from source or run locally on 2026-11-28; **no request was made to AO3** (it rate-limits, see [feature 5 research §2](../05-follow/research.md)). Anything not verified in this environment is marked _unverified_.

## 1. The meta-only command (2026-11-28)

Source: FanFicFare 4.63.0 installed at `/opt/homebrew/Cellar/fanficfare/4.63.0_1`; paths below are relative to `libexec/lib/python3.15/site-packages/fanficfare`.

Proposed command (run in an empty working directory, like the download):

```sh
fanficfare <canonical work url> -m -j -z --no-output --non-interactive
```

| Flag | Source | Effect |
| --- | --- | --- |
| `-m/--meta-only` | `cli.py:90-92` | "Retrieve and write metadata to stdout without downloading or saving chapters". |
| `-j/--json-meta` | `cli.py:96-98` | "Only JSON will be output with `--meta-only` flag". |
| `-z/--no-meta-chapters` | `cli.py:93-95` | Leaves out `zchapters`, the chapter list (a shorter JSON). |
| `--no-output` | `cli.py:102-104`, `cli.py:57-59` | `write_story` skips `writer.writeStory(...)`: no file is written. Without it, `--meta-only` still writes a title-page-only EPUB into the working directory. |
| `--non-interactive` | `cli.py:153` | Never reads stdin (login / adult-check prompts). |

### What it prints

- `cli.py:563-575`: the human-readable `pprint` branch only runs when `metaonly and not jsonmeta`, so with `-j` it is skipped.
- `cli.py:589-599` (print at `:596-598`): with `-j`, `json.dumps(getAllMetadata() + output_filename + subject_tags [+ zchapters])` is printed to **stdout**. `-z` removes `zchapters`.
- Logging: `cli.py:36-38` (root logger) installs only a `NullHandler`, so FanFicFare's `logger.info/warning` lines print nothing. On a successful run, stdout is **one JSON document and nothing else**. (The download path in `docs/fanficfare.md` parses a file for the same reason; here stdout is safe because of the flags above. The parser should still tolerate leading noise, by taking the first `{` to the end, _a design detail_.)
- `numChapters` is a **string with thousands separators** (`story.py:1167-1169`, as in feature 5 research §1), `status` is `"Completed"` or `"In-Progress"` (`adapters/base_otw_adapter.py:451-462`). The same parser as feature 5 (`parseFicMeta`) applies.
- `base_adapter.py:218,235,455` (`setMetadata('numChapters', num_chapters())`; the AO3 value read from the stats at `base_otw_adapter.py:451-453` is overwritten): `numChapters` is overwritten by `add_chapter()` with the number of chapter links found in `/navigate`, i.e. the **published** chapters (what the owner got on the last delivery is counted the same way, so the two numbers are comparable).

### Which requests it makes

`getStoryMetadataOnly()` → `extractChapterUrlsAndMetadata` (`base_otw_adapter.py:156-340`) is all a meta-only run executes (`cli.py` calls it in the retry loop before `write_story`; `get_story`/`get_chapter_text` is never reached with `-m`):

1. `GET <work>/navigate` (`base_otw_adapter.py:196-199`): the chapter list.
2. `GET <work>` (`base_otw_adapter.py:214-216`): the work page with the stats (`dl.stats dd.chapters`, status).
3. Only in special cases: one more `GET` for the adult "Proceed" link (`:232`), and the login token (`:134`) when a username is configured. Bookcarrier has neither configured.

The `?view_full_work=true` request (`base_otw_adapter.py:525-529`, `getChapterTextNum`) happens only when chapter text is fetched, so **a meta-only run is 2 requests**, versus about 3 for a download (feature 5 research §4). A chapter-URL form (`/chapters/…`) would add one request (`:164-170`), which is why only the canonical `/works/<id>` URL (already stored per follow) is used.

### How errors surface

All paths below are for one URL (`cli.py:336-337`: with a single URL, exceptions propagate instead of being logged and skipped).

| Case | Source | Observable result |
| --- | --- | --- |
| Work deleted / never existed (HTTP 404 or 410, or AO3's "Sorry, we couldn't find the work" page) | `base_adapter.py:658-660` (404/410 → `StoryDoesNotExist`), `base_otw_adapter.py:236-237` (page text), `cli.py:610-611` (`except StoryDoesNotExist: fail(dne)`) | **Exit code 0**, stdout `Story does not exist: (<url>)`, **no JSON**. `fail` is `print` (`cli.py:251`: `warn = fail = print`), not stderr. The existing `PERMANENT_DOWNLOAD_PATTERNS` (`src/fanfic/failure.ts`) read stderr, so they do not see this; and the downloader reads only the exit code and stderr. A meta-only runner must read **stdout** and treat "exit 0 + no JSON + `Story does not exist`" as deleted. |
| AO3 rate limit (429) | `fetchers/fetcher_requests.py:61-65` (429 in `status_forcelist`, `raise_on_status=False`), `:139-140` (`raise_for_status`), `:156-163` (→ `HTTPErrorFFF`), `exceptions.py:130-145` | After the library's own retries (`max_request_retries`, default 4, `backoff_factor=2`, `:49-60`), `HTTPErrorFFF` is **not** caught in `do_download`, so it propagates: Python traceback on **stderr**, exit code 1, message `HTTP Error in FFF '429 Client Error: Too Many Requests for url: …'(429)`. This already matches `isRateLimited` (`src/fanfic/failure.ts`). Note the library itself re-sends up to 4 times with exponential backoff, and honours `Retry-After` (urllib3 default), so a single 429'd fic can cost several AO3 hits and minutes before the process exits (the download timeout kills it past `downloadTimeoutMs`). |
| Other HTTP errors (403, 5xx), network down | same path | Exit 1, stderr traceback; `classifyFailure` says transient. The two can still be told apart (requirements R5.9 vs R9.1): an HTTP status error is an `HTTPErrorFFF` whose message ends in the status, `'(403)'` (`exceptions.py:141-145`); a connection failure is not caught by `fetcher_requests.py:156` (it only converts `RequestsHTTPError`), so it reaches stderr as a `requests` connection exception with no status. _The exact connection-error text was not observed (no request was made)._ |
| Hidden / locked work, adult check, login needed | `base_otw_adapter.py:244-246` (`FailedToDownload` "you don't have permission"), `cli.py:453,465,477` (`print('Login Failed on non-interactive…')` / `print('Adult check required…')` then `return`) | Permission page: exit 1. Login/adult: **exit 0, stdout text, no JSON**. Neither is a 404; a deleted-work rule must not swallow them. |
| Process killed on timeout | `downloader.ts` pattern | Same as the download: transient. |

Consequence: the meta runner has four outcomes, **ok** (JSON with a valid `numChapters`), **gone** (exit 0, stdout contains `Story does not exist`), **rate-limited / transient** (non-zero exit, with `isRateLimited` telling the 429 apart), and **unusable** (exit 0, no valid JSON, not gone: log it and leave that follow alone).

## 2. Firing at a local wall-clock time across sleep and restarts (2026-11-28)

> _Note 2026-11-28 (later the same day): the owner chose **UTC** for the check time ("hora utc mejor", `odd/tasks/06-daily-check.md` L7, L8), superseding the local-time recommendation. The findings below are kept as they were found, but the **"Time zone" and "DST edge cases" subsections are no longer used** (UTC has no DST and does not depend on the Mac's zone, so `TZ`, `new Date(y, m, d, …)` and the 23 h day do not matter). The timer findings (monotonic clock, 32-bit limit, wall clock as source of truth, capped single timer) still apply unchanged._

### How Node timers behave

- Node's docs for `setTimeout`: "When `delay` is larger than `2147483647` or less than `1`, the `delay` will be set to `1`." Checked locally (Node v26.13.1): `setTimeout(fn, 2**31)` prints `TimeoutOverflowWarning: 2147483648 does not fit into a 32-bit signed integer. Timeout duration was set to 1`. The maximum is about 24.8 days; a daily timer is far below it.
- Node timers run on libuv's loop clock (`uv_now`), derived from `uv_hrtime()`, which libuv documents as a **monotonic** clock ("not subject to clock drift", "only useful for measuring elapsed time"; libuv docs, _Miscellaneous utilities_). On macOS that is `mach_absolute_time`, which Apple documents as **not advancing while the machine is asleep** (`mach_continuous_time` is the one that does). _Unverified here: I cannot sleep this Mac in a test, and the libuv source is not installed._ Consequence if true: a timer armed at 22:00 for 09:00 (11 h) with the Mac asleep from 23:00 to 08:00 has about 10 h left when it wakes, and fires at about 18:00, not at 09:00. A long timer fires late by the time slept; it never fires early.
- Therefore a single "sleep until 09:00" timer is not reliable, and the wall clock (`Date.now()`) must be the source of truth, with timers only as wake-ups.

### Non-polling-heavy design that follows

1. Persist `lastCheckAt` (epoch ms) in a JSON file written atomically (the same `JsonFileStore` as features 2 and 5).
2. "Is a check due?" is a pure function of two timestamps: **due** when `lastCheckAt < scheduledToday ≤ now`, where `scheduledToday` is today's `HH:MM` in local time. No date strings and no "ran today" flag: the comparison is itself the once-per-day guard.
3. Check this at startup (catches "the daemon was down at 09:00") and whenever a timer fires.
4. Arm **one** timer at a time, to the sooner of the next scheduled instant and a cap (for example 15 minutes), and recompute from `Date.now()` when it fires. With the cap, a monotonic-clock stall (sleep) delays the check by at most the cap after wake, instead of by the whole sleep. Cost: at most 96 wake-ups a day that only compare two numbers, no I/O, no subprocess. This respects "no unnecessary polling" (principles), and the number to tune is the cap, a design decision.
5. Do not `unref()` blindly: the daemon is already kept alive by the bot's long polling and the retry timer follows the same single-timer rule (feature 2, R3.4).

Alternatives considered and left out of the requirements: `launchd` `StartCalendarInterval` (launchd.plist(5): a job missed during sleep runs once on wake) would need a second launchd job and a way to reach the in-memory queue; Node has no built-in wake notification (it would need a native addon or `pmset`/IOKit polling). _The `launchd.plist(5)` statement is from the man page, not exercised here._

### Time zone

- A launchd LaunchAgent has no `TZ` of its own; libc and ICU use the system zone (`/etc/localtime`). Checked on this Mac: `TZ` is unset, `date +%Z` → `-03`, `/etc/localtime → …/zoneinfo/America/Argentina/Buenos_Aires`, and `Intl.DateTimeFormat().resolvedOptions().timeZone` → `America/Buenos_Aires` in a plain Node process. So Node's local `Date` methods already use the owner's zone with no configuration. The launchd template (`launchd/*.plist`) has no `TZ` entry, and none is needed.
- Node re-reads the zone when `process.env.TZ` is assigned at runtime (verified: assigning `America/New_York` changed `new Date(...).toString()` to Eastern time), so tests can fix the zone per test without a global setting. Whether a running daemon notices the system zone changing (travel) is _unverified_; a restart picks it up.
- `new Date(y, m, d, h, min)` interprets its arguments as local time; `getHours()`, `setDate()` etc. are local, `toISOString()`/`Date.now()` are UTC instants. Store instants (epoch ms) and only convert to a local `HH:MM` to compute the schedule.

### DST edge cases (verified with `TZ=America/New_York`)

- **A time that does not exist** (2026-03-08, clocks go 02:00 → 03:00): `new Date(2026, 2, 8, 2, 30)` → `03:30 EDT`. The engine moves forward by the gap, so a 02:30 schedule still fires once that day, one hour later in wall-clock terms.
- **A time that occurs twice** (2026-11-01, 01:00–02:00 repeats): `new Date(2026, 10, 1, 1, 30)` → `01:30 EDT` (`05:30Z`), the **first** occurrence. With the due rule in the section above, the check runs once, at the first one; after it `lastCheckAt ≥ scheduledToday`, so the repeat does nothing.
- **Days are not 24 h:** on 2026-03-08 the local day is 23 h (verified). The next scheduled instant must be built from the local calendar (`setDate(getDate() + 1)` and the same `HH:MM`), never `+ 24 h`.
- The default `09:00` is not in a typical DST gap, and this Mac's zone has no DST at present, so these cases are rare; they cost nothing to get right with the rule above and must be covered by tests with `TZ` fixed to a DST zone.

## 3. Request budget and why to pause (2026-11-28)

Source: sections 1 and above, `defaults.ini:1844-1846`, `fetchers/decorators.py:115-130`, [05 research §4](../05-follow/research.md), `docs/fanficfare.md`.

- **Per followed fic, no news:** 2 requests (`/navigate` + work page), section 1.
- **Per fic with new chapters:** the 2 meta requests, then a download run, which starts again from scratch (a new process, no cache): `/navigate` + work page + one `?view_full_work=true` = about 3. Total about **5**. Whole fic, not only the new chapters (05 research §4: update mode would not save requests).
- **Inside a run FanFicFare already waits**: `slow_down_sleep_time:4` for AO3 (`defaults.ini:1846`; a random value between 0.5× and 1.5×, `decorators.py:124-130`), after **each** non-cached request, including the last. A meta-only run therefore takes about 8 s on average (2 × ~4 s) plus latency. The defaults file itself says: "AO3 is blocking people more aggressively. If you download fewer stories less often you can likely get by with reducing this sleep" (`defaults.ini:1844-1846`).
- **Between fics there is no wait at all**: every fic is a new `fanficfare` process with a fresh session, so the in-run sleep does not span two fics. Back-to-back, 30 fics would be 60 requests in about 4 minutes, a burst that looks nothing like the owner's manual use (one fic at a time, whenever), and one 429 stops everything (and AO3 has answered 429 for over half an hour to a single probe, 05 research §2). The pause between fics is therefore Bookcarrier's to add.
- **Default pause: 60 s** (`dailyCheckPauseMs: 60000`, accepted by the owner on 2026-11-28). It is conservative, not measured: AO3 publishes no number, and the cost is only waiting, since nothing is urgent (30 followed fics ≈ 30 minutes of a check that runs once a day; 100 ≈ 100 minutes). It is a config field because the owner can raise it if AO3 pushes back or lower it for few follows.
- **A 429 mid-check is expensive:** the library retries the same request up to 4 times with exponential backoff before failing (section 1), so stopping the whole check at the first 429 (decision L4) stops the traffic that would only dig the hole deeper.
- **Serialization:** the pipeline already runs all AO3 work through one promise chain (`createPipeline`, "one at a time", `src/fanfic/pipeline.ts`). Meta-only runs must join that chain so that AO3 never sees a check and a manual download at the same time.
- **Not checking while deferred:** `queue.cooldownUntil()` (`src/retry-queue/queue.ts`, `cooldownUntil`) returns the earliest deferred `nextAttemptAt` while any item is deferred, and `undefined` otherwise. That is the existing signal for "AO3 is cooling down" (05 research §2, rate-limit deferral in 02 R8.5), and it is what the check consults before each AO3 request.
- **A grown fic must not be enqueued twice:** the stored chapter count only changes **on delivery** (05 R6.1). Between the check and the delivery (Kindle asleep, deferred download), the stored count is still the old one, so the next check, or the 2-hour retry, would see "grown" again. The check has to skip a fic that already has a queue item for its URL (`queue.items()`, `QueueItem.url`).

## 4. Reusable code in the repo (2026-11-28)

- `Follows` (`src/follows/index.ts`): `onDelivered(meta)` already updates the stored chapters/status on a delivery and unfollows on `Completed` (05 R6.1, R6.4). The follows file has `followed: FollowedFic[]` with `workId`, `url`, `chapters`, `status`. It has no way to list the followed fics yet (feature 7 will add one); the check needs it.
- Pipeline (`src/fanfic/index.ts`): `createPipeline().handle(text, reply)` runs a new request end to end (download, upload, `follows.onDelivered`, queue on a transient failure). The check can reuse it for a fic that grew; `deliveredFollowUpdated` and `deliveredCompletedUnfollowed` (`src/fanfic/messages.ts`) are the existing delivery texts.
- Failure policy: `classifyFailure` and `isRateLimited` (`src/fanfic/failure.ts`).
- Queue: `Queue.items()`, `Queue.cooldownUntil()`, `deferredRetryMs` (config, default 2 h) from `src/shared/config.ts`.
- Atomic JSON state: `createJsonFileStore` (`src/shared/`) with `version` and corrupt-file backup, as the queue and follows files use.
- Startup wiring: `createDaemon` (`src/app/daemon.ts`): `start()` arms the queue timer once polling has begun, which is also when the check's schedule has to start (so the owner can be messaged).
- Config: optional fields with defaults in `CONFIG_DEFAULTS` and validation in `src/shared/config.ts` (`followsPath`, `deferredRetryMs` as models).
