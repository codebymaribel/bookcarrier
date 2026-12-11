# Research — Feature 8: Termux host on the Mi Box S

Two sources, dated 2026-12-11:

- **Field tests on the box** by the owner, 2026-12-05 to 2026-12-10, kept verbatim in Spanish in [field-report.es.md](./field-report.es.md). §1–§3 below summarize it in English; the report is authoritative when they differ.
- **A read of the repo** at a9d7d7b (§4–§6), with file:line evidence.

## 1. The device

- Mi Box S **1st gen** (MDZ-22-AB), not the 2nd gen the first proposal assumed.
- Android 9, ABI `armeabi-v7a`: a **32-bit** system, so Termux installs `arm` packages.
- RAM: ~990 MB available at rest, ~773 MB while Stremio plays video.
- Network: Wi-Fi only, no Ethernet.
- No phantom process killer (that arrived in Android 12).

## 2. What keeps the daemon alive

- **Asleep, the box is useless.** Asleep means the remote's power button, `KEYCODE_SLEEP` or `sleep_timeout` (3 h by default). The firmware suspends the CPU and turns Wi-Fi off **even with `termux-wake-lock`**. The process is frozen, not killed: it resumes with the same PID on wake. Links sent while it sleeps are only received after it wakes.
- **In the screensaver (`Dreaming`), CPU and network stay up.** A 17 h test polling `api.telegram.org` every minute had no gap over 90 s and 9 isolated failures.
- **Required box settings:**
  - `adb shell settings put secure sleep_timeout -1`;
  - never sleep the box with its remote; turn off only the monitor.
- **Reboots:** the box rebooted once on its own during the tests (a known bug). Termux does not come back by itself; Termux:Boot v0.8.1 does, verified with `adb reboot`. It must be opened once after install, and it comes from the same GitHub source as Termux, because they share a signature.
- **Supervision:** runit from `termux-services` (`$PREFIX/var/service/<name>/`). runit relaunches a service whatever its exit code. A `finish` script receives the exit code in `$1` and can mark the service `down` or wait before the relaunch.

## 3. Toolchain on the box

- **Node:** `pkg install nodejs-lts` gives Node v24.23.0 (`arm`), which meets `engines`. Plain `nodejs` is 26.x; do not use it. Moving to Node 26 is out of scope (L4).
- **Build:** TypeScript 7.0.2 has no `android` binary, so `pnpm build` fails on the box. Build and test on the Mac, copy `dist/`, `package.json` and `pnpm-lock.yaml`, and run `pnpm install --prod` on the box (`grammy` and `write-file-atomic` are pure JS).
- **FanFicFare:** 4.63.0 on Python 3.14.10. `brotli` and `apsw` need `pkg install python clang make sqlite` before `pip install fanficfare`, and compile once in several minutes. FanFicFare reaches AO3 from the box; AO3 answered 429, which the queue already handles. The box and the Mac share one public IP and therefore one AO3 limit.
- **FanFicFare settings:** it reads `~/.fanficfare/personal.ini` of the user running it. If the Mac has one, copy it with `chmod 600`.
- **Kindle over SSH:**
  - `scp`, `test -e` and `rm -f --` from Termux to the Kindle (port 2222) work with today's `commonSshArgs`, without `-O`.
  - Because of `BatchMode=yes`, the Kindle's host key must be registered once by hand before the first transfer.
  - `sshKeyPath` must point inside the Termux home; `~` is expanded.
- **Tests outside macOS:** on Linux, 963 of 975 tests pass. The 12 failures are all in `test/bookcarrierctl.test.ts`, which needs `launchctl`/`plutil`.

## 4. Mac-host artifacts in the repo (moved to `hosts/macos/` by this feature, L8; L4 had said delete)

| Artifact | Notes |
| --- | --- |
| `bin/bookcarrierctl` | Bash 3.2. Subcommands `status [--porcelain]`, `start`, `stop`, `restart`, `install`, `uninstall`, `logs [-f]`, `menubar install`, `help` (bin/bookcarrierctl:403-415). Uses `launchctl` and `plutil` (`BOOKCARRIER_PLUTIL`, :25); plist at `~/Library/LaunchAgents/…` (:42); log at `~/Library/Logs/Bookcarrier/bookcarrier.log` (:43-46). Queue counts read `queue.json` with `plutil` (:120-152). |
| `launchd/com.codebymaribel.bookcarrier.plist` | LaunchAgent template |
| `swiftbar/bookcarrier.10s.sh.template` | Menu bar plugin |
| `test/bookcarrierctl.test.ts`, `test/launchd.plist.test.ts`, `test/swiftbar-plugin.test.ts`, and their `test/fixtures` | macOS-only tests; `bookcarrierctl.test.ts` also holds the known flaky "stop: PID stays" test |

## 5. Daemon behavior a runit service builds on (no change needed)

- **Exit codes:**
  - a requested shutdown (SIGINT/SIGTERM) exits 0 (src/index.ts:65-70);
  - a config error or a failed start (bad token, or a 409 when another instance polls the same bot) exits 1 (src/index.ts:26-35, :79; src/app/daemon.ts:198).
  - `finish` can key on that: 0 means stopped on purpose, anything else means relaunch after a delay.
- **Logs:** `info` goes to stdout and the rest to stderr (src/shared/logger.ts:22). A runit `log/run` with `svlogd` captures both if `run` does `exec 2>&1`.
- **Paths:** config and state default to `~/.bookcarrier/` through `homedir()`: `config.json`, `queue.json`, `follows.json`, `daily-check.json`, `spool/` (src/shared/config.ts:72-112). They work unchanged in Termux's home.
- **Binary check:** missing `fanficfare`/`scp`/`ssh` are logged at startup (src/index.ts:37-39).

## 6. Mac-specific text outside the deleted files

- `src/app/binaries.ts:61`: "(check EnvironmentVariables.PATH in the LaunchAgent plist)". This message must become host-neutral.
- Comments that explain behavior in launchd terms: src/index.ts:26, src/app/daemon.ts:198, src/shared/logger.ts:18, src/index.ts:37.
- `docs/specs/_principles.md:27`: "Automatic startup with launchd, plus logs."
- **README.md** (README.es.md has the same sections): "Requirements" (:32), "Setup" (:44-163, including "4. Run as a LaunchAgent" :106 and "5. Restart the daemon" :141), "Control panel" (:164-215, including "Menu bar (SwiftBar)" :186), "Project layout" (:362), "Known limitations" (:446; the log-rotation item names `~/Library/Logs`).
- Earlier specs (`docs/specs/02-…`, `04-control-panel/`) are history and stay as they are.
