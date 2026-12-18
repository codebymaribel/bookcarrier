# Bookcarrier on macOS

[🇬🇧 English](./README.md) · [🇪🇸 Español](./README.es.md)

The macOS host runs the daemon as a LaunchAgent and adds a control panel (`bookcarrierctl`) and a menu bar item (SwiftBar). It meets the [host contract](../README.md). The commands below run from the repository root, and the rest of the project is described in the [main README](../../README.md).

Before installing, finish the Setup in the main README ([config file](../../README.md#2-create-the-config-file), `pnpm build`). Install FanFicFare with `brew install fanficfare`.

> **Moved from the repo root (feature 8).** The control script, the plist template and the SwiftBar plugin used to live in `bin/`, `launchd/` and `swiftbar/`. The installed plist and SwiftBar plugin still point to those old paths. If you installed them before this move, re-run `hosts/macos/bin/bookcarrierctl install` and `hosts/macos/bin/bookcarrierctl menubar install <folder>` from the new path (and fix your symlink or `PATH` entry for `bookcarrierctl`).

## Run as a LaunchAgent

The macOS host ships a template plist, [`launchd/com.codebymaribel.bookcarrier.plist`](./launchd/com.codebymaribel.bookcarrier.plist). It starts the daemon at login (`RunAtLoad`), relaunches it if it crashes but not after a clean exit (`KeepAlive: { SuccessfulExit: false }`), waits 10 s between relaunches (`ThrottleInterval`) and writes its logs to `~/Library/Logs/Bookcarrier/`.

`hosts/macos/bin/bookcarrierctl install` installs it for you: it copies the template to `~/Library/LaunchAgents/`, fills in the absolute paths of the repo and your home (launchd does not expand `~` or `$HOME`), creates the log folder, validates the plist with `plutil -lint` and loads it. Nothing to edit by hand.

```bash
brew install node@24          # stable path: /opt/homebrew/opt/node@24/bin/node
pnpm build                    # install needs dist/index.js
hosts/macos/bin/bookcarrierctl install
hosts/macos/bin/bookcarrierctl status     # Bookcarrier: running (PID 30046) · 0 in retry queue
```

- If Node 24 or `dist/index.js` is missing, `install` says which one and what to run, and writes nothing.
- Running `install` again replaces the installed plist with a fresh copy of the template and reloads the job: that is how you apply changes to the template. If the new plist is not valid, nothing is changed.
- `bookcarrierctl uninstall` unloads the job and deletes the plist. It keeps the logs, the queue and the spool.

There is no npm bin for `bookcarrierctl` (it has to work without Node on the `PATH`, for the menu bar). To run it from anywhere, symlink it into a folder on your `PATH`, or add the repo's `hosts/macos/bin/` to your `PATH`:

```bash
ln -s "$PWD/hosts/macos/bin/bookcarrierctl" ~/bin/bookcarrierctl    # from the repo root; ~/bin must be on your PATH
# or, in ~/.zshrc:
export PATH="/absolute/path/to/bookcarrier/hosts/macos/bin:$PATH"
```

It works from any directory and through a symlink. The rest of this README calls it `bookcarrierctl`; all its commands are in [Control panel](#control-panel).

A few things worth knowing:

- **Keep the `EnvironmentVariables.PATH` entry.** launchd gives its jobs almost no `PATH`, and child processes inherit it. Without Homebrew's prefix, `fanficfare` cannot be found and every download fails as if the configuration were broken. The daemon's startup check logs it if that happens.
- **The node path is the versioned Homebrew one** (`/opt/homebrew/opt/node@24/bin/node`): it survives patch upgrades and does not jump major versions. The nvm path includes the patch version and breaks on update.
- **Edit the template in `hosts/macos/launchd/`, not the installed copy**: `install` overwrites `~/Library/LaunchAgents/com.codebymaribel.bookcarrier.plist`.
- Only one instance can poll the bot: stop any `pnpm start` before installing the LaunchAgent.
- Logs: one file, `~/Library/Logs/Bookcarrier/bookcarrier.log` (no rotation), with the daemon's INFO, WARN and ERROR lines in order. `bookcarrierctl logs` shows its last lines. An install from before the single log keeps writing to the old `bookcarrier.out.log` and `bookcarrier.err.log` until you run `bookcarrierctl install` again; the old files are not deleted.

## Restart the daemon

The daemon reads `~/.bookcarrier/config.json` and loads `dist/` only at startup, so it needs a restart after any change. What to run depends on what changed:

| You changed                            | Run                                         |
| -------------------------------------- | ------------------------------------------- |
| The code (`src/`)                      | `pnpm build`, then `bookcarrierctl restart` |
| `~/.bookcarrier/config.json`           | `bookcarrierctl restart` (no build needed)  |
| The plist template (`launchd/…plist`)  | `bookcarrierctl install`                    |

`restart` stops the running process and starts it again. After a template change it is not enough, because launchd keeps the copy it loaded; `install` writes a fresh plist and reloads the job.

Check that it came back up:

```bash
bookcarrierctl status     # Bookcarrier: running (PID 30046) · 0 in retry queue
bookcarrierctl logs       # last 50 lines of bookcarrier.log
```

`running` with a PID means it is up. If it says `crashed` or `stopped` instead, the last `WARN`/`ERROR` lines of `bookcarrier.log` say why (for example, a config error names the field).

If you run it with `pnpm start` instead, stop it with `Ctrl+C` and run `pnpm start` again.

## Control panel

`hosts/macos/bin/bookcarrierctl` is the only thing that talks to `launchctl` for Bookcarrier, and the menu bar item only calls `bookcarrierctl`. It is plain Bash and needs no Node. See [Run as a LaunchAgent](#run-as-a-launchagent) to put it on your `PATH`.

| Command                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Exit                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `status [--porcelain]`     | The state (`running` with its PID, `stopped`, `crashed` with the last exit status, `not-loaded`, `not-installed`) and the number of items in the retry queue, split into those waiting to download and those waiting to send (`2 in retry queue (1 to download, 1 to send)`). `--porcelain` prints `state=`, `pid=`, `last_exit=`, `queue_items=`, `queue_download=` and `queue_send=` lines for scripts (`-` when there is no value, `?` for the queue counts when the queue file cannot be read). | 0 if running, 3 otherwise |
| `start`                    | Starts the daemon (loads the job if it is not loaded). If it is already running, says so and does nothing.                                                                                                                                                                                                                                                                                                                                                                                          | 0 / 1                     |
| `stop`                     | Sends SIGTERM, so the daemon exits cleanly and launchd does not relaunch it until `bookcarrierctl start`. Waits up to 15 s; if it is still running, says so and exits 1. Never sends SIGKILL.                                                                                                                                                                                                                                                                                                       | 0 / 1                     |
| `restart`                  | Stops and starts the daemon again, for example after `pnpm build` (loads the job if it is not loaded).                                                                                                                                                                                                                                                                                                                                                                                              | 0 / 1                     |
| `install`                  | Installs the LaunchAgent and loads it; run it again to apply template changes (see [Run as a LaunchAgent](#run-as-a-launchagent)).                                                                                                                                                                                                                                                                                                                                                                | 0 / 1                     |
| `uninstall`                | Unloads the job and deletes its plist. Keeps the logs, the queue and the spool.                                                                                                                                                                                                                                                                                                                                                                                                                     | 0 / 1                     |
| `logs [-f]`                | The last 50 lines of `bookcarrier.log`. `-f` (or `--follow`) keeps following it until `Ctrl+C`.                                                                                                                                                                                                                                                                                                                                                                                                     | `tail`'s                  |
| `menubar install <folder>` | Installs the SwiftBar plugin into `<folder>` (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                           | 0 / 1                     |
| `help`                     | Prints the usage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 0                         |

An unknown command or option prints the usage and exits 2. When the LaunchAgent is not installed, `start`, `stop` and `restart` exit 1 with `Bookcarrier is not installed. Run: bookcarrierctl install`.

**Custom `queuePath`:** `bookcarrierctl` and the menu bar read the queue from `~/.bookcarrier/queue.json`. If you set `queuePath` in `config.json`, also set `BOOKCARRIER_QUEUE_FILE` to the same path (it does not read `config.json`).

Under the hood it uses `launchctl list`, `bootstrap`, `bootout`, `kickstart [-k]` and `kill SIGTERM` on `gui/$(id -u)/com.codebymaribel.bookcarrier`, so those still work by hand if you ever need them.

### Menu bar (SwiftBar)

[SwiftBar](https://github.com/swiftbar/SwiftBar) shows the daemon's state in the menu bar and lets you start or stop it with a click.

1. `brew install swiftbar`
2. Open SwiftBar and choose a plugin folder when it asks (for example `~/SwiftBarPlugins`).
3. Install the plugin into that folder:

   ```bash
   bookcarrierctl menubar install ~/SwiftBarPlugins
   ```

   It writes `bookcarrier.10s.sh` there, with this repo's path filled in. Run it again if you move the repo.

The icon has a different symbol for each state, so it does not depend on color:

| State                               | Icon                                               | First menu line                              | Actions       |
| ----------------------------------- | -------------------------------------------------- | -------------------------------------------- | ------------- |
| Running                             | filled book (`book.fill`)                          | `Running · PID 30046`                        | Stop, Restart |
| Stopped or not loaded               | outlined book (`book`)                             | `Stopped`                                    | Start         |
| Crashed                             | warning triangle (`exclamationmark.triangle.fill`) | `Crashed (last exit 9) — launchd will retry` | Start         |
| Not installed                       | closed book (`book.closed`)                        | `Not installed`                              | Install       |
| `bookcarrierctl` missing or failing | question mark (`questionmark.circle`)              | the error                                    | none          |

- The second line shows the retry queue split by stage: `Retry queue: 1 to download · 1 to send` (both parts always, even when one is 0), `Retry queue: empty` when it has no items, or `Retry queue unreadable`.
- Actions run the matching `bookcarrierctl` command in the background (no Terminal window) and refresh the menu right after.
- Every menu also has **Open logs** (`bookcarrier.log` in Console), **Open spool folder** (`~/.bookcarrier/spool` in Finder) and **Open queue file**.
- The plugin refreshes every 10 seconds (the `10s` in its name). A state-changing `bookcarrierctl` command run in the terminal also refreshes it at once.
- To start SwiftBar at login, use SwiftBar's own "Launch at login" setting.
