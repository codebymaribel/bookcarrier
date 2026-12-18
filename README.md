# Bookcarrier

🇬🇧 English · [🇪🇸 Español](./README.es.md)

A small personal daemon that carries books to your Kindle from your phone, through a private Telegram bot ready to read in KOReader.

Share ebooks and PDFs (EPUB, MOBI, PDF) to the bot as files and copies them to a books folder on the Kindle, it also handles fanfics from [Archive of Our Own](https://archiveofourown.org) (AO3), share an AO3 link with the bot, and a few moments later the EPUB is on the Kindle.

## Behind the scenes

```
phone ──share link──▶ Telegram bot ──▶ Bookcarrier  ──FanFicFare──▶ EPUB ──scp──▶ Kindle

phone ──send file──▶ Telegram bot ──▶ Bookcarrier ──getFile──▶ EPUB/MOBI/PDF ──scp──▶ Kindle
```

## What it does today

- Accepts an AO3 work link shared to the bot, even when the share menu sends the title and the URL together (Downloads the fic as an EPUB with [FanFicFare](https://github.com/JimmXinu/FanFicFare), named `<work-id>-<title>.epub` so the name is stable.).
- Accepts a document sent to the bot as a file (EPUB, MOBI or PDF by default, up to 20 MB) and copies it to its folder on the Kindle (`/mnt/us/documents/books/` by default, not the fics' folder). If a file with that name is already there, it asks whether to replace it.
- Copies it to the Kindle with `scp`.
- On an **in-progress** AO3 fic, the delivery message has a **Follow** button: it stores the fic with the number of chapters delivered, so the daily check (feature 6) knows where to look from. **Unfollow** stops following it, and a followed fic that becomes complete is unfollowed on its own.
- **Checks your followed fics for new chapters once a day** and sends you the new chapters on its own, with one message per updated fic (see [Daily update check](#daily-update-check)).
- Has bot commands `/list`, `/drop` and `/status` to see the followed fics and the retry queue, stop following a fic and check the daemon's state (see [Bot commands](#bot-commands)).
- Tells you, in the chat, whether it was delivered or exactly what failed.
- If the failure is transient (AO3 down or rate-limiting, the Kindle's Wi-Fi asleep), it **keeps the request in a persistent queue and retries it on its own** for up to 30 minutes; if AO3 is still rate-limiting (`429`) by then, it keeps the request and tries again every 2 hours for up to 24 hours. A fic that is already downloaded and only misses the Kindle is never abandoned: after those 30 minutes it is retried every 30 minutes until it is delivered (see [Retry queue](#retry-queue)). A document you send as a file gets the same treatment: if the Kindle is unreachable it is saved and retried until it arrives.

- Runs 24/7 on the host you choose: a macOS LaunchAgent with a control panel and menu bar item, or an Android TV box under Termux; it starts on its own and comes back if it crashes (see [Run it 24/7: choose a host](#4-run-it-247-choose-a-host)).
- Only answers **you**: messages from any other Telegram account are ignored without a reply.

## Requirements

| What                                                 | Notes                                                                                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A host to run it on                                  | Any system that meets the [host contract](./hosts/README.md): macOS ([guide](./hosts/macos/README.md)) or an Android TV box with Termux ([guide](./hosts/termux/README.md)). |
| Node 24.15+                                          | `nvm use` reads `.nvmrc` for development; each host says how to get Node 24 (macOS: Homebrew's `node@24`; Termux: `nodejs-lts`).                               |
| [pnpm](https://pnpm.io)                              |                                                                                                                                                   |
| [FanFicFare](https://github.com/JimmXinu/FanFicFare) | `brew install fanficfare` on macOS, `pip install fanficfare` on Termux; it has to be on the host's `PATH`.                                        |
| A Telegram bot                                       | Create one with [@BotFather](https://t.me/BotFather) and keep its token.                                                                          |
| A Kindle with SSH access                             | A jailbroken Kindle running an SSH server, for example KOReader's (listens on port **2222**). The host and the Kindle must be on the same network. |
| A dedicated SSH key                                  | Already authorized on the Kindle, with permissions `600` or `400`.                                                                                |

## Setup

```bash
nvm use
pnpm install
pnpm build
```

### 1. Find your Telegram ID

The bot only answers the owner, so it needs your numeric Telegram ID (not your @username). A quick way is to write a few lines with [grammY](https://grammy.dev) that reply with `ctx.from.id`, or to use any "what is my ID" bot.

### 2. Create the config file

The real config lives **outside** the repository, in `~/.bookcarrier/config.json`. The repo only ships `config.example.json`, with placeholders.

```bash
mkdir -p ~/.bookcarrier
cp config.example.json ~/.bookcarrier/config.json
chmod 600 ~/.bookcarrier/config.json
```

Then edit it:

| Field                  | Required | Default                                                                                                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | :------: | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `telegramToken`        |    ✔     |                                                                                                                 | Token from @BotFather. **Never commit it.**                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ownerId`              |    ✔     |                                                                                                                 | Your numeric Telegram ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `kindleUser`           |    ✔     |                                                                                                                 | SSH user on the Kindle (usually `root`).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `kindleHost`           |    ✔     |                                                                                                                 | IP or hostname only, **without** the user.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `sshKeyPath`           |    ✔     |                                                                                                                 | Path to the private key. A leading `~` is expanded.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `kindlePort`           |          | `2222`                                                                                                          | SSH port on the Kindle (`22` if you use USBNetwork's sshd).                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `remotePath`           |          | `/mnt/us/documents/books/`                                                                                      | Destination folder for the fics on the Kindle. **It must already exist**: `scp` does not create folders.                                                                                                                                                                                                                                                                                                                                                                    |
| `documentFolders`      |          | `{ "epub": "/mnt/us/documents/books/", "mobi": "/mnt/us/documents/books/", "pdf": "/mnt/us/documents/books/" }` | Which document formats are accepted and where each one goes. Keys are lower-case extensions without the dot (`pdf`, not `PDF` or `.pdf`); values are absolute folders on the Kindle (a missing trailing `/` is added). If present, it **replaces** the default as a whole (it is not merged): leave a format out to stop accepting it. Every folder must already exist. A format KOReader cannot open (for example `azw3`) can be added, but it will not be readable there. |
| `downloadTimeoutMs`    |          | `600000`                                                                                                        | Maximum time for a download (10 min).                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `uploadTimeoutMs`      |          | `120000`                                                                                                        | Maximum time for the copy (2 min).                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `sshConnectTimeoutSec` |          | `10`                                                                                                            | SSH `ConnectTimeout`.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `queuePath`            |          | `~/.bookcarrier/queue.json`                                                                                     | Retry queue state file. A leading `~` is expanded.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `followsPath`          |          | `~/.bookcarrier/follows.json` | Followed fics state file (also keeps the last 10 delivered fics that offered Follow). A leading `~` is expanded. |
| `spoolDir`             |          | `~/.bookcarrier/spool`                                                                                          | Where downloaded EPUBs wait for delivery. Never the system temp folder. `~` is expanded.                                                                                                                                                                                                                                                                                                                                                                                    |
| `giveUpAfterMs`        |          | `1800000`                                                                                                       | Give up on a queued request this long after it was first enqueued (30 min).                                                                                                                                                                                                                                                                                                                                                                                                 |
| `retryBackoffMinutes`  |          | `[1, 2, 4, 8, 15]`                                                                                              | Wait before each retry, in minutes. A non-empty list of positive integers.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `deferredRetryMs`      |          | `7200000`                                                                                                       | When AO3 keeps answering `429` past `giveUpAfterMs`, the request is kept and retried this often (2 h). See [Retry queue](#retry-queue).                                                                                                                                                                                                                                                                                                                                     |
| `deferredGiveUpAfterMs` |          | `86400000`                                                                                                      | A request deferred by AO3's rate limit is abandoned once its next retry would land later than this after it was first enqueued (24 h).                                                                                                                                                                                                                                                                                                                                      |
| `kindleRetryMs` |          | `1800000` | A fic already downloaded that cannot reach the Kindle is retried this often (30 min) once the backoff ladder runs out, with no limit, until it is delivered. A positive integer. See [When the Kindle does not answer](#when-the-kindle-does-not-answer). |
| `dailyCheckTime` | | `"12:00"` | Time of day of the daily update check, `"HH:MM"` (24 h), in **UTC**, not the host's local time. The default `"12:00"` UTC is 09:00 in Argentina (UTC−3); for another zone, add or subtract its offset. An invalid value (for example `"9:00"` or `"24:00"`) does **not** stop the daemon, unlike the other fields: it logs a warning and disables only the daily check until you fix it and restart. See [Daily update check](#daily-update-check). |
| `dailyCheckPauseMs` | | `60000` | Pause between two fics checked in one run (1 min), so AO3 is not hit in a burst. A non-negative integer. |
| `dailyCheckStatePath` | | `~/.bookcarrier/daily-check.json` | Daily check state file (when the last check started, fics still to check, fics the queue gave up on). A leading `~` is expanded. |

If a required field is missing or has the wrong type, the daemon does not start and the log says which field is wrong.

### 3. Run it

```bash
pnpm start        # node dist/index.js
```

Run `pnpm build` again after changing the code. Stop it with `Ctrl+C` (a clean exit). Only **one** instance can poll a given bot at a time; a second one gets a Telegram `409 Conflict`.

At startup the daemon checks that `fanficfare`, `scp` and `ssh` can be found on the `PATH`. If one is missing it logs an error naming it (and the `PATH` it searched), but it still starts.

To keep it running in the background, use a host (next section) instead of `pnpm start`.

### 4. Run it 24/7: choose a host

`pnpm start` is enough to try it, but it stops when you close the terminal. To keep it running, and to start it again after a reboot or a crash, run it on a **host**: a setup that starts, supervises and logs the daemon on your system. The daemon does not depend on any one of them; [`hosts/README.md`](./hosts/README.md) is the contract a host must meet and lists the available ones:

- [macOS](./hosts/macos/README.md): a LaunchAgent, plus the `bookcarrierctl` control panel and a menu bar item (SwiftBar).
- [Termux](./hosts/termux/README.md): an Android TV box (tested on a Mi Box S), supervised by runit, started at boot by Termux:Boot, deployed from your dev machine with `hosts/termux/bin/box`.

Only **one** instance can poll a bot at a time: stop the old host before starting a new one.

## Using it

Share (or paste) an AO3 work link to the bot, or send it a document as a file. It replies right away and again when it is done.

| You send                                                                        | The bot answers                                                                            |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A link to a work (also `…/works/123/chapters/456`, `…/collections/x/works/123`) | `Got it, downloading…`, then `Delivered “Title” to your Kindle.`                           |
| Text with no AO3 link                                                           | It does not recognize a valid AO3 link.                                                    |
| A link to a series, a user page, a collection page…                             | That type of link is not supported yet.                                                    |
| A link, but AO3 is down, rate-limiting (429/403) or times out                   | It could not download it right now and will keep retrying for up to 30 minutes.            |
| A link to a work that does not exist                                            | The cause; it is **not** retried.                                                          |
| A link, but the Kindle is off or asleep                                         | `I downloaded “Title” but couldn't send it to your Kindle (…). I'll keep it and retry until the Kindle is awake and on the Wi-Fi.` |
| (later) a queued request gets through                                           | `Delivered “Title” to your Kindle.`                                                        |
| (later) 30 minutes pass without success (download not completed)                | It gave up, with the last error. Share the link again to try once more.                    |
| (later) 30 minutes pass and the Kindle still does not answer (fic already downloaded) | Once: `I still can't reach your Kindle, so “Title” hasn't been sent yet. Please check that it's on, awake and on the Wi-Fi. I'll try again in about 30 minutes and keep trying until it gets there.` Later failed attempts are silent. |
| (later) 30 minutes pass and AO3 still answers `429`                             | FanFicFare is having trouble with AO3; it saved the request and will try again in about 2 hours, for up to 24 hours. |
| A link while a request is waiting on AO3's `429`                                | It saves it without downloading (AO3 is not hit) and says when it will try.                |
| (later) 24 hours pass and AO3 still answers `429`                               | It gave up because AO3 kept rate-limiting FanFicFare, with the last error.                 |
| A link, but the SSH key or `scp` is misconfigured                               | A configuration error naming the problem (missing key, open permissions, `scp` not found). |

If a message contains several AO3 links, only the first one is used.

Following a fic (in-progress AO3 fics only; documents are never followed):

| This happens | The bot answers |
| --- | --- |
| An in-progress fic is delivered | `Delivered “Title” to your Kindle.` with a **Follow** button. |
| → you tap **Follow** | `Following “Title” — 12 chapters delivered.` and the button becomes **Unfollow**. |
| → you tap **Unfollow** | `OK, I'm no longer following “Title”.` and the button disappears. |
| You send the link of a followed fic again | `Delivered “Title” to your Kindle. I updated your follow: now 14 chapters.` with an **Unfollow** button: the stored chapters and status update on their own. |
| A fic that is already complete is delivered | `Delivered “Title” to your Kindle.` with **no** button: complete fics are not followed. |
| You send a followed fic again and it is complete now | `Delivered “Title” to your Kindle. It's complete now, so I'm no longer following it.` It is unfollowed on its own, with no button. |
| → you tap an old **Follow** button, after 10 newer fics were delivered (or the fic is unknown) | `I don't have that fic any more. Send me its link again to follow it.` Nothing is stored. |
| FanFicFare leaves no usable chapter metadata | The fic is still delivered, with **no** **Follow** button, and a warning is logged. |
| The followed fics file is unreadable at startup | `The file with your followed fics was unreadable, so I started with none followed. The old file was kept as <path> so it can be inspected.` (the old file is `follows.json.corrupt-<timestamp>`). |

A fic's **Follow** button keeps working for the last 10 delivered fics, even across a daemon restart. Followed fics do not count towards that limit. A request that was deferred by AO3's rate limit offers **Follow** too, when it is finally delivered.

For a document (EPUB, MOBI, PDF, as a file; the caption is ignored):

| You send                                                          | The bot answers                                                                                                                           |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `Libro.epub`, not yet on the Kindle                               | `Got it, checking your Kindle…`, then `Delivered “Libro.epub” to your Kindle.`                                                            |
| A file in a format that is not accepted (`.azw3`, `.jpg`, a GIF…) | `I can't send that kind of file. Send me one of: EPUB, MOBI, PDF.` (the list comes from `documentFolders`)                                |
| A file bigger than 20 MB                                          | `That file is 25 MB; I can only fetch files up to 20 MB from Telegram.` Nothing is downloaded.                                            |
| `Libro.epub`, already on the Kindle                               | `“Libro.epub” is already on your Kindle. Replace it?` with two buttons, **Replace** and **Cancel**.                                       |
| → you tap **Replace**                                             | The file is downloaded and overwritten, then `Delivered “Libro.epub” to your Kindle.`                                                     |
| → you tap **Cancel**                                              | `OK, I left “Libro.epub” as it was. Nothing was sent.`                                                                                    |
| → you tap a button after 10 minutes, or after a daemon restart    | `That request is no longer pending. Send me the file again.`                                                                              |
| A file, but the Kindle is off or asleep (unreachable)             | `I couldn't reach your Kindle to send “Libro.epub” (…). I'll keep it and retry until the Kindle is awake and on the Wi-Fi.` The file is saved in the spool and queued (see [When the Kindle does not answer](#when-the-kindle-does-not-answer)). |
| (later) a queued file reaches the Kindle                          | `Delivered “Libro.epub” to your Kindle.` If a file of that name is now on the Kindle, the question is asked instead, with **Replace** and **Keep** (see [When the Kindle does not answer](#when-the-kindle-does-not-answer)). |
| A file, and the Kindle fails for a permanent reason (e.g. the SSH key is missing) | The configuration message, as before. Nothing is queued. |
| A file, but Telegram's download fails                             | `I couldn't get that file from Telegram: …`                                                                                               |
| A file, but the SSH key or `ssh`/`scp` is misconfigured           | A configuration error naming the problem.                                                                                                 |

The name on the Kindle is the file's name with the characters the Kindle's FAT32 partition rejects (`\ / : * ? " < > |`) turned into `_`: `Dune: Messiah.epub` arrives as `Dune_ Messiah.epub`. Accents are kept (`Corazón.pdf`). Extensions are matched ignoring case (`Report.PDF` is accepted).

## Bot commands

Three commands let you see and manage what the bot is doing without opening the machine it runs on. Text after the command is ignored (`/list@your_bot` works too); any other text, including an unknown command, is handled as before. They make no request to AO3 and never touch the Kindle.

| Command | What it does |
| --- | --- |
| `/list` | Two sections: **Following (N)**, your followed fics with author and chapters delivered (oldest first), and **Retry queue (N)**, the queued requests with their stage (waiting to download / waiting to send to the Kindle) and when the next attempt is due. An empty section says so. A long list arrives as several messages. |
| `/drop` | One button per followed fic. Tap one to stop following it: `OK, I'm no longer following “Title”.` Its button disappears and the others stay, so you can drop several from the same message. There is no confirmation step. |
| `/status` | A short summary: how many fics you follow, the retry queue by stage (`Retry queue: 1 to download · 2 to send`), whether AO3's rate-limit deferral is active and until when, and the last and next daily check (or that one is running or paused, with the fics left). |

- `/drop` only unfollows. It **never touches the retry queue**: an update of that fic already waiting there is still delivered.
- Every time these commands show is in the **local time of the machine running the daemon** (for example `today 09:00`), not UTC like `dailyCheckTime`. On the Termux host, check it once with `/status` (see the Termux guide).
- The command menu (the list that appears when you type `/`) is registered **only in your chat** with the bot, each time the daemon starts. If that registration fails, a warning is logged and the commands still work when typed.
- **Dropped a fic by mistake?** Send its link again and tap **Follow**.

## Daily update check

Once a day the bot looks at every fic you follow and, when one has new chapters, downloads it and sends it to the Kindle, without you doing anything.

- **When:** every day at `dailyCheckTime`, in **UTC** (default `"12:00"`, which is 09:00 in Argentina). At most one check per UTC day.
- **Catch-up:** if the host was asleep or the daemon was down at that time, the check starts as soon as the host wakes or the daemon starts (within about 15 minutes after waking), once. With no state file yet and the time already passed today, it runs at once.
- **How:** each followed fic is asked for its metadata only (no chapters, no file), one after another with `dailyCheckPauseMs` between them. The EPUB is downloaded only when AO3 shows more chapters than the ones you have. See [docs/fanficfare.md](docs/fanficfare.md).

| What the check finds | What happens |
| --- | --- |
| More chapters | The fic is downloaded and delivered like any other, and you get one message with an **Unfollow** button: `I sent you a new chapter of “Title”!!` or `I sent you 2 new chapters of “Title”!!`. |
| Fewer chapters (rare) | The current version is delivered, then the old file is deleted from the Kindle. You get the normal `Delivered “Title” to your Kindle. I updated your follow: now 10 chapters.` message. |
| The fic is complete, no new chapters | It is unfollowed: `“Title” is complete, so I'm no longer following it.` |
| The fic is complete and has new chapters | The chapters are delivered first; then one message says it was delivered, is complete and is no longer followed. |
| The fic was deleted from AO3 | It is unfollowed: `“Title” is no longer on AO3, so I'm no longer following it. The copy on your Kindle stays.` Its retry-queue item is removed too. The file on the Kindle is **kept**. |
| Nothing changed | Silence. You get no message. |
| The fic is already in the retry queue | If its EPUB is not downloaded yet, it is skipped that day (no request to AO3) and looked at again by the next daily check. If the EPUB is already downloaded and waiting for the Kindle, the check reads AO3: with **more** chapters than the waiting copy it downloads the newer version and **replaces** the queued one (the old spool file is deleted, the chapter range covers everything not yet delivered), with the same number or fewer it is skipped. |
| AO3 rate-limits (`429`) or the network fails | The check stops, you are told nothing, and the fics not yet checked are retried every 2 hours (`deferredRetryMs`) until done. While any queued request is deferred, the check waits and tries again later. |
| One fic fails with another AO3 error (403, 5xx, a login page) | That fic is skipped with a warning in the log; it is asked again the next day. |
| The Kindle is off | The delivery goes into the retry queue as usual, and the check goes on with the next fic. |

If a download the check started is given up by the retry queue (or fails permanently on its first try), the bot remembers that chapter count in `daily-check.json` and does not retry that fic until AO3 shows **more** chapters than that, or you send its link yourself. A link you sent by hand that was given up is not remembered: the next check treats it normally.

## Retry queue

Every failure is classified as **transient** or **permanent**:

- **Transient** — network failure, AO3 `429`/`403`, a timeout, the Kindle not answering. Retrying can fix it, so the request goes into the queue.
- **Permanent** — the work does not exist, `fanficfare` or `scp` cannot be launched, the SSH key is missing or has open permissions. Retrying will not fix it, so the bot reports it right away and nothing is queued.

A queued request remembers its **stage**. If the download failed, the retry downloads again; if only the copy to the Kindle failed, the EPUB is already in the spool and the retry only runs `scp` — AO3 is not hit again.

- **Backoff:** retries happen 1, 2, 4, 8 and 15 minutes apart (cumulative 1, 3, 7, 15, 30).
- **Give up:** 30 minutes after it was first enqueued, a request that has not downloaded is abandoned — except when AO3 is still rate-limiting (`429`), see [below](#when-ao3-keeps-rate-limiting-429). A fic that is already downloaded is never abandoned, see [When the Kindle does not answer](#when-the-kindle-does-not-answer).
- **Notifications:** one message when it is enqueued, one when it is delivered (with the title), one when it is given up (with the last error). Failed attempts in between are silent.
- **Persistence:** the queue lives in `~/.bookcarrier/queue.json` (written atomically) and the EPUBs in `~/.bookcarrier/spool/`. After a restart the daemon restores the queue, reschedules the retries and deletes spool files no queued item refers to. If the queue file is unreadable, it is kept aside as `queue.json.corrupt-<timestamp>`, the daemon starts with an empty queue and tells you.
- **No idle work:** with an empty queue there is no timer at all; otherwise a single timer points at the next due retry.

The window and the ladder are configurable (`giveUpAfterMs`, `retryBackoffMinutes`).

### When AO3 keeps rate-limiting (`429`)

AO3 can answer `429 Too Many Requests` for hours. A request whose 30-minute window runs out while the last error is still a `429` is **not** abandoned:

- It is kept as **deferred** (in the queue file, so it survives a restart) and retried **every 2 hours**.
- You get one message saying FanFicFare is having trouble with AO3 and when it will try again. Failed deferred retries are silent; a delivery is announced as usual.
- It is abandoned (and you are told, with the last error) once its next retry would land more than **24 hours** after it was first enqueued.
- While any request is deferred, AO3 is considered to be **cooling down**: a new link is not downloaded, it is saved as deferred and tried together with the earliest deferred request. This avoids prolonging the rate limit. Likewise, once a deferred retry gets another `429`, the other deferred requests due at that moment wait another 2 hours without hitting AO3.
- Only rate-limit failures are deferred. Any other download failure (AO3 `403`/`5xx`, a timeout) is still abandoned at 30 minutes. A deferred request that downloads stops being deferred: if it then cannot reach the Kindle it waits for the Kindle like any downloaded fic (every 30 minutes, one notice, no limit), and it no longer holds AO3 in cooldown.

Both limits are configurable (`deferredRetryMs`, `deferredGiveUpAfterMs`).

### When the Kindle does not answer

When a fic is already downloaded (its EPUB is in the spool) and only the Kindle is unreachable, the request is **never abandoned**:

- It walks the normal ladder (1, 2, 4, 8 and 15 minutes; cumulative 30) and then is retried **every 30 minutes** (`kindleRetryMs`) with no limit, until it is delivered. Only `scp` runs; AO3 is not hit again.
- When it enters the 30-minute cadence you get **one** message: `I still can't reach your Kindle, so “Title” hasn't been sent yet. Please check that it's on, awake and on the Wi-Fi. I'll try again in about 30 minutes and keep trying until it gets there.` Later failed attempts are silent; the delivery is announced as usual.
- `/drop` only unfollows and does not touch the queue, so there is no manual way to remove a waiting item; it leaves the queue when it is delivered.
- If the saved copy of a waiting item has disappeared from the spool (deleted by hand, disk cleanup), the item is dropped and you get one message: `I lost the saved copy of “<name>”, so I can't send it to your Kindle. Share the link again (or send the file again) to retry.`
- If the waiting fic is one you follow and the daily check finds it **longer** on AO3, the newer version replaces the waiting one (one item, one delivery message with all the new chapters). If that item was already waiting for the Kindle, the new one waits too without a second notice. If the newer download fails, the old copy keeps waiting.

**Documents** (EPUB, MOBI or PDF sent as a file) follow the same rules. When the Kindle is unreachable, at the existence check or at the copy, the file is downloaded from Telegram into the spool, queued with its folder and name, and you get `I couldn't reach your Kindle to send “Libro.epub” (…). I'll keep it and retry until the Kindle is awake and on the Wi-Fi.` It is then retried on the same schedule, with the same one-time notice, and `Delivered “Libro.epub” to your Kindle.` when it arrives; the spool copy is removed afterwards. Before copying, the retry checks the Kindle folder for a file of that name: if there is one it is **never overwritten without asking**: the bot sends you the question once, with **Replace** and **Keep** buttons, and the document waits in the queue (no more retries, `/list` shows it as waiting for your answer) until you answer, even across a daemon restart. The question compares the two copies: when both are FanFicFare EPUBs from AO3 it gives the chapters of each (`“Fic.epub” is already on your Kindle. Queued copy: 14 chapters. On the Kindle: 12 chapters. Replace it?`); otherwise it gives the size and date of each (`… Queued copy: 1.2 MB, received 15 Dec. On the Kindle: 1.1 MB, 10 Dec. Replace it?`). To read the Kindle's copy the bot copies it back over SSH; if that fails it falls back to size and date, and if even that fails it just asks `“Libro.epub” is already on your Kindle. Replace it?`. **Replace** copies it over and removes it from the queue (`Delivered “Libro.epub” to your Kindle.`); **Keep** drops the queued copy (`OK, I kept “Libro.epub” as it is on your Kindle and dropped the queued copy.`). Answering after the item is gone gets `That request is no longer pending. Send me the file again.` If the Kindle is unreachable right after you tap **Replace**, the document is queued with that answer remembered, so it is copied over without asking again. A permanent error (such as a missing SSH key) is still just reported and nothing is queued. A queued document is listed by `/list` and `/status` by its file name.

## How it works

1. `ownerOnly` drops every update that is not from the owner, without replying.
2. `extractWorkLink` finds the AO3 URL inside the text (checking the exact hostname) and rebuilds the canonical URL `https://archiveofourown.org/works/<id>`.
3. `downloadEpub` runs `fanficfare` as a subprocess in an empty folder of the spool and picks up the single `.epub` it leaves there. FanFicFare itself names and sanitizes the file.
4. `uploadToKindle` checks the SSH key first (the same criterion SSH uses), then runs `scp`.
5. Next to the EPUB, `fanficfare` writes `<name>.epub.json` (`--json-meta-file`). `parseFicMeta` reads the published chapter count (`numChapters`) and the status (`Completed` / `In-Progress`) from it, with no extra request to AO3. If the JSON is missing or unusable, the fic is still delivered, just without a **Follow** button. Once the fic is delivered, `follows.onDelivered` decides whether to offer **Follow**, update a followed fic or unfollow it (`follows.json`). A request deferred by AO3's rate limit reads this metadata once it is finally downloaded, so it offers **Follow** when it is delivered.
6. The bot replies. On success the EPUB is deleted from the spool; on a transient failure the request goes into the retry queue; on a permanent one the error is reported and the EPUB deleted.
7. Once a day (and as catch-up after sleep or downtime) `daily-check` asks `fetchFicMeta` for each followed fic's metadata only (`fanficfare -m -j -z --no-output`), pausing `dailyCheckPauseMs` between fics. A fic whose `numChapters` grew goes through the same pipeline and retry queue as a link you send (and, when the fic has fewer chapters, `removeFromKindle` deletes the old file after the new one is delivered). A `429` or a network error stops the check and the rest is retried every `deferredRetryMs`. The decision "is a check due?" is made against the UTC wall clock, so sleep does not matter, and the state lives in `daily-check.json`.

For a document:

1. `ownerOnly` also drops documents and button taps that are not from the owner.
2. `validateDocument` accepts the file only if its extension is a key of `documentFolders` and Telegram declares it at most 20 MB, and `sanitizeFileName` builds the name it will have on the Kindle.
3. `existsOnKindle` runs `ssh … test -e '<folder><name>'`, with the path single-quoted so the Kindle's shell never interprets any character of the name. Exit `0` means it exists, `1` that it does not; anything else means the Kindle is unreachable, and nothing is downloaded.
4. If it exists, the bot asks with **Replace** / **Cancel** buttons and returns right away. Only the Telegram `file_id`, the name and the folder are kept, in memory, for 10 minutes.
5. To deliver, the file is downloaded from Telegram (`getFile` + `fetch`) into a temporary folder of its own (never the spool), sent with `uploadToKindle` to its folder, and the temporary folder is deleted whatever the outcome. If the Kindle is unreachable the file goes to the spool and the retry queue instead (see [When the Kindle does not answer](#when-the-kindle-does-not-answer)). The bot token never appears in a log line or a message.

A few deliberate choices:

- **Subprocesses use `spawn`, never `exec`**, and everything is async: nothing blocks the event loop.
- **Configuration problems and delivery failures are told apart without reading `scp`'s exit code**: a bad key is detected _before_ launching `scp`, a missing binary by the `error` event, and any other failure is a delivery failure.
- **Messages are processed one at a time**, in arrival order (grammY's long polling). A second link is acknowledged when the first one finishes. New requests and retries share the same line, so AO3 and the Kindle only ever see one operation at a time.
- Error messages show only the last useful line of a subprocess's stderr, never a stack trace. The full detail goes to the log.

## Project layout

```
src/              one folder per bounded context; each exposes an index.ts, the only thing
                  other contexts import; unit tests sit next to the module they test (*.test.ts)
  index.ts        entrypoint: loads the config, checks binaries, starts long polling
  app/            composition root
    daemon.ts       startup: restores the queue, reconciles the spool, arms the retry timer
    binaries.ts     startup check that fanficfare, scp and ssh are on the PATH
  telegram/       Telegram interface
    bot.ts          owner filter, /list /drop /status, text/document handlers, the Replace/Cancel, Follow/Unfollow and drop buttons
  fanfic/         fics shared as AO3 links
    pipeline.ts     the request and retry flow (orchestration), one operation at a time
    ao3-link.ts     finds and validates the AO3 work link in a message
    downloader.ts   FanFicFare subprocess wrapper
    fic-meta.ts     reads a fic's chapter count and status from FanFicFare's metadata file
    failure.ts      transient vs permanent failure classification, AO3 rate-limit (429) detection
    meta-check.ts   metadata-only FanFicFare run for the daily check (no chapters, no file)
    messages.ts     every text about fics, and their error → message mapping
  follows/        followed fics
    follows.ts      Follow, Unfollow, the last 10 delivered fics and the follows.json state
    messages.ts     every text about following fics, and the corrupt-follows-file notice
  daily-check/    daily update check of the followed fics
    schedule.ts     "is a check due?" against the UTC wall clock, with catch-up
    state.ts        the persisted check file daily-check.json (last start, fics left, give-up records)
    daily-check.ts  the check itself: meta-only look at each fic, one at a time
    messages.ts     the texts of the automatic unfollows (complete, deleted)
  commands/       the owner's /list, /drop and /status: plain-text replies and abstract drop buttons
    commands.ts     list, drop and status, read-only over follows, the retry queue and the daily check
    format.ts       times in the host's local time, message splitting under Telegram's limit
    messages.ts     the texts of the three commands and the command menu
  documents/      documents sent to the bot as files
    flow.ts         the document flow (orchestration), including the Replace/Cancel question
    document.ts     document validation and file name sanitization
    telegram-file.ts downloads a file sent to the bot (getFile + fetch), without leaking the token
    pending.ts      in-memory pending Replace/Cancel questions, with a 10-minute expiry
    messages.ts     every text about documents, and their error → message mapping
  retry-queue/    retry queue
    queue.ts        backoff, give-up window and AO3 rate-limit deferral policy
    state.ts        the persisted queue file (atomic writes, corrupt-file backup)
    spool.ts        one directory per queued request, holding its EPUB
    scheduler.ts    the single timer that wakes up for the next due item
    messages.ts     the corrupt-queue-file notice
  kindle/         delivery to the Kindle
    uploader.ts     scp subprocess wrapper
    ssh.ts          SSH options and key check shared by scp and ssh; existence check on the Kindle; removeFromKindle (deletes a replaced file)
    messages.ts     the Kindle configuration-problem text
  shared/         config.ts (loads and validates ~/.bookcarrier/config.json), logger.ts,
                  json-file.ts (atomic, versioned JSON file read/write shared by the queue and the follows),
                  subprocess.ts (helpers for the subprocess wrappers), messages.ts (generic text)
docs/specs/       the specifications (see below)
hosts/            what is specific to each system that runs the daemon; README.md is the host contract
  macos/          LaunchAgent plist, bookcarrierctl, SwiftBar plugin and their tests
  termux/         runit service, Termux:Boot script, bookcarrierctl and box (deploy), and their tests
```

## Development

```bash
pnpm test          # run the tests once
pnpm test:watch    # watch mode
pnpm typecheck     # tsc --noEmit
pnpm build         # compile src/ to dist/
```

The tests never call AO3 or the Kindle: the subprocesses and Telegram's API are replaced by fakes.

## Specifications

The project is built spec-first. Each feature has its own folder in [`docs/specs/`](./docs/specs) with `requirements.md` (EARS requirements), `research.md`, `design.md` and `tasks.md`; the rules shared by every feature are in [`_principles.md`](./docs/specs/_principles.md). The specs are the source of truth.

## Roadmap

| #   | Feature                                               | State        |
| --- | ----------------------------------------------------- | ------------ |
| 1   | Send an AO3 fic from a link                           | ✅ Done      |
| 2   | Retry queue + start at login with launchd (+ deferral on AO3 `429`) | ✅ Done      |
| 3   | Send a document as a file (EPUB, MOBI, PDF)           | ✅ Done      |
| 4   | Control panel: `bookcarrierctl` + menu bar (SwiftBar) | ✅ Done      |
| 5   | “Follow” button and chapter tracking                  | ✅ Done      |
| 6   | Daily update check for new chapters                   | ✅ Done      |
| 7   | `/list`, `/drop`, `/status` commands                  | ✅ Done      |
| 8   | Run on any host; Termux host for an Android TV box    | ✅ Done      |

## Known limitations

- A request that has not downloaded stops being retried 30 minutes after the first failure and is abandoned; the link has to be shared again (one tap from the phone). The window is configurable (`giveUpAfterMs`). Only AO3's `429` rate limit gets the longer, 24-hour deferral.
- A fic that is already downloaded but cannot reach the Kindle is never abandoned: it is retried every 30 minutes (`kindleRetryMs`) with no limit, and there is no manual way to remove it from the queue (`/drop` does not touch it); it leaves only when delivered.
- A request that is still on its first attempt when the daemon stops is lost; only requests already in the queue survive a restart.
- Titles with accents lose them in the file name and in the confirmation message (`Corazón` → `Coraz_n`), because FanFicFare sanitizes file names.
- Only individual AO3 works are supported (no series or collections).
- Documents sent as files are limited to 20 MB (the Bot API's download limit) and, like fics, wait in the queue (no limit) when the Kindle is unreachable. If a queued document finds a same-name file on the Kindle, the bot asks Replace / Keep and keeps it queued until you answer.
- A document is validated by its extension only; its content is not checked.
- The daemon writes no log files: its host captures the output, and the project does not rotate it. On macOS the single log file is never rotated; on Termux `svlogd`'s default rotation applies.

## A note on AO3

This is a personal tool for your own reading. Please respect [AO3's Terms of Service](https://archiveofourown.org/tos) and don't hammer the site. FanFicFare already backs off on errors, and Bookcarrier sends one request at a time.
