# Tasks — Feature 8: Hosts layer and the Termux host

Each task ships with its test (Vitest). See [design.md](./design.md) and [requirements.md](./requirements.md); findings in [research.md](./research.md) and the [field report](./field-report.es.md).

Prerequisites:

- Branch `feature/08-termux-host`, cut from `docs/roadmap-drop-feature-8` (a9d7d7b).
- **No test touches the box, Telegram, AO3 or the Kindle.**
  - Every external binary is replaced by a fake through its env var: `BOOKCARRIER_SV`, `BOOKCARRIER_SSH`, `BOOKCARRIER_RSYNC`, `BOOKCARRIER_PNPM`, `BOOKCARRIER_SLEEP`, `BOOKCARRIER_TAIL`, plus the macOS host's existing `BOOKCARRIER_LAUNCHCTL` and `BOOKCARRIER_PLUTIL`.
  - `HOME` and `PREFIX` point to `mkdtemp` dirs, removed in teardown.
  - Fakes record their arguments to a file the test reads.
- Each test of a script asserts the exit code, the exact stdout and stderr, and the recorded calls, through the script's public interface.
- Scripts stay compatible with macOS's Bash 3.2, so the suite on the Mac exercises them.
- Tasks marked **Shared code** change something existing behavior uses; each carries a regression-guard bullet. Each task is one unit of behavior, sized for a commit of about 400 authored lines; moved files count as renames.

The order: the macOS move first (it frees `bin/` and `test/` and sets up `hosts/` in the config), then the `src/` text, then the Termux pieces from the inside out (service, `bookcarrierctl`, `box`), and the docs last.

## Tasks

- [x] **T1 — Move the macOS host to `hosts/macos/`** (tests `hosts/macos/test/*.test.ts`). **Shared code**, Risk item 3 (paths others use): its own commit.
  - `git mv` `bin/bookcarrierctl`, `launchd/`, `swiftbar/`, `test/bookcarrierctl.test.ts`, `test/launchd.plist.test.ts`, `test/swiftbar-plugin.test.ts` and `test/fixtures/` under `hosts/macos/`. The top-level `bin/`, `launchd/`, `swiftbar/` and `test/` end up empty and are removed.
  - `bookcarrierctl`: `resolve_repo` goes three levels up; `PLIST_TEMPLATE` and `PLUGIN_TEMPLATE` resolve from the script's host directory. SwiftBar template: the `CTL` default becomes `__REPO__/hosts/macos/bin/bookcarrierctl`.
  - `vitest.config.ts` adds `hosts/**/*.test.ts`; `tsconfig.json` adds `hosts` to `include`.
  - Tests: only `REPO`, `SCRIPT`, template paths and the fake-repo builder change. **No assertion changes; every moved test passes** (criterion 2, R6.1).
  - Test (new): `install` writes a plist whose `ProgramArguments` point to `<repo>/dist/index.js`, and `menubar install` writes a plugin whose `CTL` is `<repo>/hosts/macos/bin/bookcarrierctl` (R6.1).
  - Regression guard: `pnpm test` passes with the same number of tests as before the move.

- [x] **T2 — Host-neutral `src/` text** (test `src/app/binaries.test.ts`). **Shared code** (text only).
  - `src/app/binaries.ts`: the missing-binaries message ends with "(check the PATH the host gives the daemon; see hosts/README.md)" instead of the LaunchAgent plist (R5.1).
  - Test: the exact new message; `grep -ri "launch" src/` finds nothing host-specific in non-test code (R5.1, criterion 13).
  - Comments at `src/index.ts`, `src/app/daemon.ts` and `src/shared/logger.ts` say "supervisor" or "host" instead of launchd (R5.2). No code change.
  - Regression guard: every existing test passes unchanged except the one asserting the old message.

- [x] **T3 — Termux runit service and boot script** (test `hosts/termux/test/service.test.ts`).
  - `hosts/termux/service/run`, `service/finish`, `service/log/run`, `boot/bookcarrier` as in design.md. Shebang: `#!/data/data/com.termux/files/usr/bin/sh`. The tests run each one with `sh <file>`.
  - Test: `finish 0` → no `sv` call and no sleep, exit 0, so `sv restart` relaunches (R2.2, criterion 6; changed in L12).
  - Test: `finish 1` and `finish -1` → fake `sleep` called with `10`, no `sv` call (R2.3, criterion 7).
  - Test: `run` with a fake `node` and a temp `HOME` → it runs `node dist/index.js` from `$HOME/bookcarrier`, with stderr arriving on stdout (R2.1).
  - Test: `run` with no `$HOME/bookcarrier` → exit 1, no `node` call.
  - Test: `log/run` creates `$PREFIX/var/log/sv/bookcarrier` and execs `svlogd -tt` on it (fake `svlogd`).
  - Test: `boot/bookcarrier` calls `termux-wake-lock`, then `sshd`, then sources `$PREFIX/etc/profile.d/start-services.sh`, in that order (fakes, plus a fake `start-services.sh` that records being sourced) (R2.4).

- [x] **T4 — Termux `bookcarrierctl`** (test `hosts/termux/test/bookcarrierctl.test.ts`).
  - `hosts/termux/bin/bookcarrierctl`, Bash, as in design.md (R3).
  - Test: `status` with fake `sv` saying `run: … (pid 123) 45s` and a `queue.json` with 1 download and 2 upload items → "Bookcarrier: running (PID 123) · 3 in retry queue (1 to download · 2 to send)", exit 0. `--porcelain` gives `state=running`, `pid=123`, `queue_items=3`, `queue_download=1`, `queue_send=2` (R3.2, criterion 4).
  - Test: `down:` → `down`, exit 3. No service directory → `not-installed`, exit 3. No `queue.json` → `0` counts. Unreadable `queue.json` → `?` counts (R3.2).
  - Test: `start`, `stop`, `restart` → `sv up`, `sv down`, `sv restart` on the service. When not installed → message on stderr, exit 1, no `sv` call (R3.3).
  - Test: `install` copies `run`, `finish` and `log/run` to `$PREFIX/var/service/bookcarrier/` with mode 755, the boot script to `~/.termux/boot/bookcarrier`, then calls `sv up`. Running it twice leaves the same files (idempotent). A missing `sv` → message and exit 1 (R3.4).
  - Test: `uninstall` calls `sv down`, removes the service directory and the boot script, and leaves `~/.bookcarrier/*` and the log directory untouched (R3.4).
  - Test: `logs` prints the last 50 lines of `current`; `logs -f` calls the fake `tail` with `-F`; a missing log → message, exit 1 (R3.5).
  - Test: `help` → usage, exit 0. An unknown command → usage on stderr, exit 2.
  - Test: the script uses no `plutil` or `launchctl` (it runs with a `PATH` holding only the fakes and `node`) (R3.6).

- [x] **T5 — `box` (run from the dev machine)** (test `hosts/termux/test/box.test.ts`).
  - `hosts/termux/bin/box`, Bash, as in design.md (R4).
  - Test: `deploy` calls, in order: `pnpm build`, `pnpm test`, `ssh <alias>` (recreate `next`), `rsync -a --relative dist package.json pnpm-lock.yaml hosts/termux <alias>:.bookcarrier-deploy/next/`, `ssh` (`pnpm install --prod --frozen-lockfile`), `ssh` (swap), `ssh` (`bookcarrierctl install` and `restart`). Exit 0 (R4.2).
  - Test: `pnpm test` fails → "deploy failed at: tests", exit 1, **no `ssh` or `rsync` call** (R4.3, criterion 3).
  - Test: the remote `pnpm install` fails → stops before the swap: no swap or restart call, exit 1 (R4.3).
  - Test: the `rsync` arguments name only those four paths; never `config.json`, `.bookcarrier`, `spool` or a key (R4.6).
  - Test: `BOOKCARRIER_BOX=other-alias box status` → `ssh other-alias …`; with no variable, the default alias is `bookcarrier-box` (R4.1, criterion 12).
  - Test: `status` and `status --porcelain` run the remote `bookcarrierctl status` and pass its stdout and exit code through (0 and 3) (R4.4).
  - Test: `logs` runs the remote `logs`; `logs -f` uses `ssh -t` (R4.4).
  - Test: `shell` calls `ssh -t <alias>` with `cd ~/bookcarrier && exec "${SHELL:-bash}" -l` (R4.5, criterion 11).
  - Test: an unknown command → usage on stderr, exit 2.

- [x] **T6 — Docs: host contract, Termux guide, README, principles, roadmap**.
  - `hosts/README.md`: the contract (R1.1), each line naming its source in `src/`, and the host list (R1.2).
  - `hosts/macos/README.md` and `README.es.md`: these sections from the top-level README, with the new paths and the R6.3 reinstall note (R6.2, R6.3):
    - "4. Run as a LaunchAgent";
    - "5. Restart the daemon";
    - "Control panel", including "Menu bar (SwiftBar)".
  - `hosts/termux/README.md` and `README.es.md`: the full guide from R7.2, including:
    - `rsync` in `pkg install` and `npm install -g pnpm@11` (design gaps);
    - the `bookcarrier-box` alias example and `BOOKCARRIER_BOX`;
    - moving off the Mac first;
    - deleting the field tests' `~/.termux/boot/start.sh` and `~/probe.sh`;
    - the manual rollback from `~/bookcarrier.prev`;
    - the `~/storage` and `adb` warnings.
  - Top-level `README.md` and `README.es.md` (R7.1, R7.4):
    - the setup sections moved to the macOS guide are replaced by "Run it 24/7: choose a host";
    - the layout tree adds `hosts/`;
    - the "Known limitations" log item drops `~/Library/Logs`;
    - roadmap row 8 is added.
  - `docs/specs/_principles.md`: the R7.3 line.
  - Check: every link and anchor added resolves; no top-level doc still tells the reader to run `bin/bookcarrierctl`.

## Manual verification (on the box, before closing the feature)

- [x] On the Mac, before merging: `bookcarrierctl uninstall` (old path) or remove the LaunchAgent, so the Mac no longer polls the bot.
- [x] Follow `hosts/termux/README.md` from scratch on the box: packages (confirm `pnpm` and `rsync`), box settings, SSH key-only, alias on the Mac, Kindle key and host key, `config.json` and `personal.ini` with `chmod 600`.
- [x] `box deploy` from the Mac; then `bookcarrierctl install` is done by the deploy; `box status` shows running with a PID (criteria 4, 11).
- [x] `box logs` shows the daemon's startup lines; `box shell` opens in `~/bookcarrier` (criterion 11).
- [x] `adb reboot`: the service comes back by itself. This confirms the boot script starts runit's supervisor (criterion 5).
- [x] `bookcarrierctl stop`: the daemon exits 0 and stays down; `bookcarrierctl start` brings it back (criterion 6).
- [x] Run a second instance with the same token (for example `node dist/index.js` by hand on the box): the service's daemon exits 1 and is relaunched about 10 s later (criterion 7).
- [x] Sleep the box with the remote, wake it: the daemon resumes and the daily check catches up (criterion 8).
- [x] Send a link with the monitor off: it is delivered (criterion 9).
- [x] `box deploy` ends without "Could not restart" (sv waits 7 s by default for the daemon to stop; if it times out, note how long the stop takes).
- [x] Run `box status` and `bookcarrierctl` over SSH: confirm `#!/usr/bin/env bash` works in an SSH session (termux-exec).
- [x] `/status` and `/list` times match the box's clock in your time zone, not UTC. Under runit the daemon may not inherit Termux's `TZ`; if it shows UTC, report it (follow-up: export `TZ` in `service/run`).
- [ ] 48 h without intervention: links answered and delivered, the daily check at its UTC time, no restarts other than the forced ones (`box logs`) (criterion 10).

## Coverage: acceptance criterion → task

| Criterion                        | Task           |
| -------------------------------- | -------------- |
| 1 suite passes                   | T1–T5          |
| 2 macOS host from the new path   | T1             |
| 3 failing test copies nothing    | T5             |
| 4 install, start, status         | T4, manual     |
| 5 reboot                         | T3, manual     |
| 6 stop stays down                | T3, T4, manual |
| 7 409 relaunch after 10 s        | T3, manual     |
| 8 sleep and wake                 | manual         |
| 9 link with the monitor off      | manual         |
| 10 48 h                          | manual         |
| 11 `box status`, `logs`, `shell` | T5, manual     |
| 12 `BOOKCARRIER_BOX`             | T5             |
| 13 no host text in `src/`        | T2             |

## Coverage: requirement → task

| Requirement | Task |
| ----------- | ---- |
| R1          | T6   |
| R2          | T3   |
| R3          | T4   |
| R4          | T5   |
| R5          | T2   |
| R6.1        | T1   |
| R6.2, R6.3  | T6   |
| R7          | T6   |

## Coverage gaps

- Real `sv`, `runsvdir`, `svlogd` and Termux:Boot are only exercised on the box (manual).
- Sleep and wake, and the 48 h run, are manual by nature.
