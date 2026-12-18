# How Bookcarrier uses FanFicFare

[FanFicFare](https://github.com/JimmXinu/FanFicFare) is the tool that turns an AO3 link into an EPUB. Bookcarrier does not import it as a library: it runs the `fanficfare` command-line program as a subprocess and picks up the file it leaves behind.

Version checked for this document: **FanFicFare 4.63.0** (Homebrew, `brew install fanficfare`).

## At a glance

| What | Where | Value |
| --- | --- | --- |
| Binary | `src/fanfic/downloader.ts` `FANFICFARE_BIN` | `fanficfare`, found on the `PATH` |
| Download entry point | `src/fanfic/downloader.ts` `downloadEpub(url, outDir, opts)` | one subprocess per download |
| Metadata-only entry point | `src/fanfic/meta-check.ts` `fetchFicMeta(url, outDir, opts)` | one subprocess per fic checked by the daily check |
| Arguments | `downloadEpub` | `<url> -f epub --non-interactive --json-meta-file -o output_filename=${storyId}-${title}${formatext}` |
| Working directory | `cwd` of the subprocess | `outDir`, an empty spool folder for this request |
| Timeout | config `downloadTimeoutMs` | default `600000` (10 min), then `SIGKILL` |
| FanFicFare config files | FanFicFare's own lookup | none of Bookcarrier's; see "Configuration" |

## Who calls it

There are two places that run FanFicFare: `downloadEpub` in `src/fanfic/downloader.ts` (a full download) and `fetchFicMeta` in `src/fanfic/meta-check.ts` (metadata only, see [The metadata-only check](#the-metadata-only-check-daily-check)). Everything else reaches it through the pipeline in `src/fanfic/pipeline.ts`, which receives it as the `download` dependency (`PipelineDeps.download`) so tests can replace it with a fake.

```
Telegram message with an AO3 link
  └─ fanfic/pipeline.ts  handle()          new request
       └─ download(id, link.canonicalUrl)
            └─ spool.prepare(id)        empty folder ~/.bookcarrier/spool/<id>/ (spoolDir)
            └─ downloadEpub(url, dir, { timeoutMs: config.downloadTimeoutMs })

Retry timer (feature 2 queue, item in the "download" stage)
  └─ fanfic/pipeline.ts  retry()
       └─ download(item.id, item.url)   same helper, same call
```

- The URL is always the **canonical** work URL built by `src/fanfic/ao3-link.ts` (`https://archiveofourown.org/works/<id>`), never the raw text the owner shared. A chapter link or a collection link is normalized to the work first.
- Other modules only know FanFicFare by name:
  - `src/app/binaries.ts` checks at startup that `fanficfare` (with `scp` and `ssh`) is on the `PATH`, and logs an error if not. The daemon starts anyway.
  - `src/fanfic/failure.ts` reads FanFicFare's error output to decide whether a failure is worth retrying.
  - `src/fanfic/messages.ts` has the owner-facing text for "FanFicFare could not be started".

## The command, argument by argument

```sh
fanficfare https://archiveofourown.org/works/<id> \
  -f epub \
  --non-interactive \
  --json-meta-file \
  -o 'output_filename=${storyId}-${title}${formatext}'
```

| Argument | Why |
| --- | --- |
| `<url>` | The canonical AO3 work URL. |
| `-f epub` | Output format. KOReader on the Kindle reads EPUB. |
| `--non-interactive` | FanFicFare never stops to ask a question (login, adult check). Together with stdin closed (`stdio: ["ignore", …]`), a prompt makes it fail at once instead of hanging until the timeout. |
| `--json-meta-file` | Also writes the fic's metadata as JSON next to the EPUB (see "The metadata file"). It comes from the same run, so it costs no extra request to AO3. |
| `-o output_filename=…` | Overrides one FanFicFare setting for this run. `${storyId}`, `${title}` and `${formatext}` are **FanFicFare's** template variables, not JavaScript ones. That's why the string is in plain quotes in the code. FanFicFare fills them in and makes the name file-system safe itself. Result: `12345678-My_Fic_Title.epub`. |

## How the subprocess is run

All of this is in `downloadEpub`:

- **Async, never blocking.** `child_process.spawn`, wrapped in a promise. The bot keeps handling other messages while a download runs.
- **Working directory = `outDir`.** It is an empty folder exclusive to this request (`src/retry-queue/spool.ts`), so FanFicFare's EPUB is the only one there. Bookcarrier does not try to predict the file name. After the run it lists the folder and takes the single `.epub`.
- **Both output pipes are read.** stdout is read and thrown away. For stderr, only the last part is kept, for the logs. Reading both prevents the child from blocking on a full pipe.
- **Timeout.** After `downloadTimeoutMs` the process gets `SIGKILL`, and the download fails with reason `timeout`.
- **Result.** `{ filePath, title, meta? }` (`meta` is described below, `metaWarning` carries the reason when it is missing). The title comes from the file name minus the `<storyId>-` prefix and the extension. FanFicFare has already sanitized it, so accents become `_` (`Corazón` → `Coraz_n`), a known limitation listed in the README.

## Outcomes and how they are classified

| What happened | Error | Classified as (`src/fanfic/failure.ts`) | Effect |
| --- | --- | --- | --- |
| `spawn` fails (`ENOENT`: not installed or not on `PATH`) | `DownloadLaunchError` | permanent | reported to the owner at once, never queued |
| Exit code ≠ 0, stderr says the work does not exist (`StoryDoesNotExist`, `(404)`, `HTTP Error 404`) | `DownloadFailedError("exit-code")` | permanent | reported, never queued |
| Any other exit code ≠ 0 (AO3 down, 403, network) | `DownloadFailedError("exit-code")` | transient | queued, retried with backoff (feature 2); abandoned when the 30-minute window runs out |
| Exit code ≠ 0 with a rate-limit message (**429**) | `DownloadFailedError("exit-code")` | transient, and rate-limited (`isRateLimited`) | queued like the row above; when the window runs out it is **deferred** instead of abandoned (see "AO3 rate limiting") |
| Timeout | `DownloadFailedError("timeout")` | transient | queued |
| Exit 0 but no EPUB, an empty EPUB, or more than one | `DownloadFailedError("no-file" / "multiple-files")` | permanent | reported, never queued |

stderr (often a Python traceback) goes to the log only, never to the owner, so the owner never sees raw tracebacks.

## Configuration

**Bookcarrier ships no FanFicFare config file.** The only setting it changes is `output_filename`, through `-o` on each run.

FanFicFare still reads its own config files, in this order. Later ones override earlier ones:

1. its built-in `defaults.ini` (inside the installed package);
2. `~/.fanficfare/defaults.ini`, `$XDG_CONFIG_HOME/fanficfare/defaults.ini`, `./defaults.ini`;
3. `~/.fanficfare/personal.ini`, `$XDG_CONFIG_HOME/fanficfare/personal.ini`, `./personal.ini`;
4. options given with `-o` (highest priority).

Consequences:

- `./` is the request's empty spool folder, so a `personal.ini` in the repo or in the daemon's directory is **never** read.
- To change FanFicFare's behavior for Bookcarrier (for example to log in to AO3 for works restricted to registered users), create `~/.fanficfare/personal.ini` in the home of the user that runs the daemon. Under launchd that's your user, since it is a LaunchAgent.
- `--non-interactive` means a login or adult-content prompt cannot be answered at run time. FanFicFare prints that it needs `username`/`password` or `is_adult:true` in `personal.ini` and exits with an error.

Built-in AO3 defaults that matter for Bookcarrier (`[archiveofourown.org]` in FanFicFare's `defaults.ini`):

- `use_view_full_work: true` (default): all chapters are fetched in **one** request to `?view_full_work=true`, not one request per chapter. Together with the work page and `/navigate`, a download is about 3 requests to AO3, whatever the chapter count.
- `slow_down_sleep_time: 4`: FanFicFare waits about 4 s between requests to the same site.

## launchd and the `PATH`

launchd gives its jobs almost no `PATH`. The LaunchAgent template (`hosts/macos/launchd/com.codebymaribel.bookcarrier.plist`) sets `EnvironmentVariables.PATH` to include Homebrew's prefix. Without it, `fanficfare` is not found and every download fails with `DownloadLaunchError`. The startup check in `src/app/binaries.ts` logs this case.

## AO3 rate limiting (429)

AO3 answers `429 Too Many Requests` when it is hit too often, and FanFicFare then exits with an error. `classifyFailure` (`src/fanfic/failure.ts`) treats it as transient like any non-zero exit, so it is retried with the backoff ladder. `isRateLimited` (same file) additionally recognizes it in stderr or in the error message: `Too Many Requests`, `HTTP Error 429`, `429 Client Error` or `(429)`. A bare "429" inside a work id never matches. Only a download that exited with a non-zero code (not a timeout, not an upload) can be rate-limited.

What changes for a rate-limited download (feature 2, R8; `src/retry-queue/queue.ts`):

- When the 30-minute window (`giveUpAfterMs`) runs out and the last failure is still a rate limit, the item is **deferred** instead of abandoned. It keeps its spool and is retried every `deferredRetryMs` (default 2 h, `7200000`).
- It is never abandoned: it keeps being retried every `deferredRetryMs` until it goes through, so the owner never has to share the link again. (`deferredGiveUpAfterMs` is gone; an older config that sets it still loads and the field is ignored.)
- While any request is deferred, a **new link is not downloaded**: it is enqueued as deferred, without a download, and tried with the earliest deferred item. When a deferred retry gets another 429, the other deferred downloads due at that moment wait another delay without touching AO3.
- Any other failure (timeout, 403/5xx, Kindle asleep) is still abandoned at 30 minutes.

Bookcarrier only runs FanFicFare when the owner sends a link or the queue retries one, so the request rate stays low. See [docs/specs/02-retry-queue/requirements.md](specs/02-retry-queue/requirements.md) (R8) and [docs/specs/05-follow/research.md](specs/05-follow/research.md) §2 and §4. A deferred download that finally succeeds reads its metadata like any other, so Follow is offered when it is delivered.

## The metadata-only check (daily check)

Once a day, the daily check (feature 6, `src/daily-check/daily-check.ts`) looks at every followed fic without downloading it. It calls `fetchFicMeta` in `src/fanfic/meta-check.ts`, which runs:

```sh
fanficfare <url> -m -j -z --no-output --non-interactive
```

| Argument | Why |
| --- | --- |
| `-m` (`--meta-only`) | Reads the work's metadata only: no chapters are fetched. |
| `-j` (`--json-meta`) | Prints the metadata as one JSON object on stdout. |
| `-z` (`--no-meta-chapters`) | Does not add the metadata pseudo-chapters. |
| `--no-output` | Writes no file. |
| `--non-interactive` | Never stops to ask a question (login, adult check); with stdin closed a prompt fails at once. |

It runs in an empty folder of the spool, one subprocess at a time through the same chain as downloads and queue retries, with the same `downloadTimeoutMs` timeout. `numChapters` and `status` are read from the JSON by the same `parseFicMeta` as above.

`fetchFicMeta` returns one of four results (anything else it cannot read is `unusable`, never a guess):

| Result | When | What the daily check does |
| --- | --- | --- |
| `meta` | stdout has a JSON object with a valid `numChapters` | compares it with the stored count (new chapters, fewer chapters, complete, unchanged) |
| `gone` | the work does not exist: FanFicFare prints `Story does not exist` on **stdout** and exits **0** (also accepted: a non-zero exit with `StoryDoesNotExist`, `(404)` or `(410)` on stderr) | unfollows the fic and tells the owner; the Kindle copy stays |
| `unusable` | exit 0 but no valid JSON or `numChapters` (a login page, an adult check, stdout above 1 MiB, empty output) | logs a warning, leaves the fic unchanged, tells nobody |
| `failed` | non-zero exit (or the timeout, reported as `network`), with a class from `classifyAo3Failure`: `rate-limited`, `network`, `http-error` (403/5xx, permission page) or `other` | see below |

A launch failure (`fanficfare` not installed or not on the `PATH`) is not a result: it throws `DownloadLaunchError`, the same as `downloadEpub`; the daily check logs an error and skips that fic.

**How failures stop or skip the check:**

- `rate-limited` (429) and `network` (including a timeout) **stop** the check at once. The fic that failed and the ones not yet checked are kept in `daily-check.json` and retried every `deferredRetryMs` (2 h by default). The owner is told nothing.
- `http-error` and `other` **skip** that fic with a warning in the log; the check goes on with the next one and the fic is asked again the next day.
- If any retry-queue item is deferred by AO3's rate limit, no meta request is sent at all: the check waits until the later of the cooldown end and `deferredRetryMs`.
- A fic that already has a retry-queue item is skipped without any request.

**Requests to AO3.** A metadata-only run costs **2 requests** (the work page and `/navigate`). A fic whose chapters changed then also gets a full download (about 3 more, see "Configuration"), so about **5** in total, and only when the chapter count grew (or is lower, which replaces the file); a day with nothing new costs 2 requests per followed fic. `dailyCheckPauseMs` (default `60000`, 60 s) is the pause between the end of one fic's check and the start of the next one's, never after the last one, on top of FanFicFare's own ~4 s between requests.

## The metadata file

With `--json-meta-file`, FanFicFare writes `<output_filename>.json` (`<storyId>-<title>.epub.json`) in the same folder as the EPUB, for example `12345678-My_Fic_Title.epub.json`. After finding the EPUB, `downloadEpub` reads `<filePath>.json` (when it knows the work id) and passes it to `parseFicMeta` (`src/fanfic/fic-meta.ts`). Two fields matter:

- `numChapters`: the published chapter count. FanFicFare writes it as a **string grouped with commas** (`"12"`, `"1,204"`), so the parser accepts a number or a string, strips the separators, and requires a positive integer.
- `status`: `Completed` or `In-Progress`. Anything else is treated as unknown.

The work id and URL come from the AO3 link Bookcarrier already parsed, not from the JSON. The `.json` file does not trip the single-`.epub` check, because `findEpub` only looks at `.epub` files.

The file is never fatal. If it is missing, unreadable, invalid JSON or has no valid `numChapters`, the download still succeeds and `DownloadResult.meta` is left empty. The bot logs a warning with the work id (`no chapter metadata for work <id>: <reason>`), delivers the fic as usual and sends the delivery message **without** the Follow button. See [feature 5's design](specs/05-follow/design.md).

## Testing

Tests never run the real `fanficfare` and never touch AO3. They sit next to the code they test:

- `src/fanfic/downloader.test.ts`: the arguments, the spool-folder handling, the timeout, the error cases and the metadata file, with a stand-in process;
- `src/fanfic/failure.test.ts`: transient vs permanent and the rate-limit detection;
- `src/fanfic/meta-check.test.ts`: `fetchFicMeta`'s arguments, the four results and the launch failure, with a stand-in process;
- `src/fanfic/fic-meta.test.ts`: `parseFicMeta` (the comma-grouped `numChapters`, the status);
- `src/fanfic/pipeline.test.ts`: the pipeline injects a fake `download` through its dependencies.
