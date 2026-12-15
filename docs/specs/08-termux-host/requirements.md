# Requirements — Feature 8: Hosts layer and the Termux host (Mi Box S)

See the [project principles](../_principles.md). The findings behind each decision are in [research.md](./research.md) and the owner's [field report](./field-report.es.md).

> **Status: requirements approved by the owner on 2026-12-11. Next: design.**

## Goal

Bookcarrier can run on any system its owner chooses. The daemon (`src/`) stays host-agnostic, and a documented **host contract** says what any host must provide. Each supported host lives in its own folder under `hosts/`:

- `hosts/termux/` is new: it runs the daemon 24/7 on an Android TV box under Termux, supervised by runit and started at boot by Termux:Boot. It is the owner's host (her Mi Box S).
- `hosts/macos/` is the existing LaunchAgent setup (`bookcarrierctl`, the plist and the SwiftBar plugin), moved there unchanged.

## Decisions made (2026-12-11)

- **Hosts layer inside this repo** (L8): `hosts/<name>/` plus a documented host contract, not a separate repo. A host never requires changes in `src/`.
- **The macOS host is moved to `hosts/macos/`, not deleted** (L8). This supersedes L4's "delete the Mac files". The owner uses the box; the Mac stays a supported host for others.
- **The owner's host is the box** (L3). Her Mac builds, tests and deploys to it.
- **The Termux host has its own `bookcarrierctl`** (L3, L4): same name and subcommand style as the macOS one, written in Bash over runit (Q4). It reads `queue.json` with `node`.
- **`box` command, run from a dev machine** (Q1, L7): `deploy`, `status`, `logs` and `shell`.
- **The SSH alias is configurable** (L8): `BOOKCARRIER_BOX`, default `bookcarrier-box`, so nobody's IP, port or key is in the repo.
- **Relaunch 10 s after a failure** (Q2).
- **Deployed to `~/bookcarrier` on the box**; config and state stay in `~/.bookcarrier` (Q3).
- **Node 24 (`nodejs-lts`) only**; Node 26 is out of scope (L4).

## Requirements (EARS)

### R1 — Host contract

- R1.1: The repo shall document a host contract in `hosts/README.md`, stating what the daemon guarantees and what a host must provide:
  - **Start:** `node dist/index.js` from a built checkout or a deployed copy with production dependencies, on Node `>=24.15.0 <25`.
  - **Exit codes:** 0 on a requested stop (SIGINT/SIGTERM), which must not be relaunched. Any other code is a failure, which should be relaunched after a delay.
  - **Logs:** on stdout (info) and stderr (warnings and errors). The host captures them.
  - **Files:** config and state in `~/.bookcarrier/` by default.
  - **Required binaries on the `PATH`:** `fanficfare`, `ssh`, `scp`.
  - **One instance per bot token:** a second one makes both fail with 409.
  - **The Kindle's SSH host key** must be known beforehand (`BatchMode=yes`).
- R1.2: `hosts/README.md` shall list the available hosts with a one-line description and a link to each host's guide.

### R2 — Termux host: service

- R2.1: `hosts/termux/` shall provide a runit service for the daemon:
  - a `run` script that starts `node dist/index.js` from `~/bookcarrier` with Termux's `PATH` and sends stderr to the log;
  - a `log/run` script that writes the log with `svlogd`.
- R2.2: When the owner stops the service (`bookcarrierctl stop` or `sv down`), the daemon shall exit 0 and the service shall stay down. When the owner restarts it (`bookcarrierctl restart`, `sv restart`, or the end of a deploy), the daemon shall exit 0 and be relaunched at once. (_Changed 2026-12-11, L12: first "any exit 0 stays down", which cancelled every restart under runit._)
- R2.3: When the daemon exits with any other code (for example 1 on a 409 or a bad token), the service shall relaunch it only after a 10-second delay.
- R2.4: `hosts/termux/` shall provide a Termux:Boot script that takes the wake lock, starts `sshd` and starts the runit supervisor, so the service comes back after a reboot without opening Termux.

### R3 — Termux host: `bookcarrierctl` on the box

- R3.1: `bookcarrierctl` shall offer `status [--porcelain]`, `start`, `stop`, `restart`, `logs [-f]`, `install`, `uninstall` and `help`, over runit (`sv`).
- R3.2: `status`:
  - shall show the service state (running, down, or not installed), the PID when running, and the retry queue split by stage;
  - shall use the macOS host's line format: "Bookcarrier: running (PID n) · N in retry queue (D to download · S to send)";
  - with `--porcelain`, shall print stable `key=value` lines;
  - shall exit 0 when running and 3 otherwise.
- R3.3: `stop` shall stop the service so it is not relaunched; `start` shall bring it up again.
- R3.4: `install` shall put the service (R2.1) and the boot script (R2.4) in place and enable the service. `uninstall` shall remove them and keep the config, state, spool and logs.
- R3.5: `logs` shall show the end of the service log; `logs -f` shall follow it.
- R3.6: `bookcarrierctl` shall be a Bash script that needs only the packages the Termux guide installs (no `plutil`, no `launchctl`).

### R4 — Termux host: `box` (run from the dev machine)

- R4.1: `box` shall reach the box through the SSH alias named by `BOOKCARRIER_BOX`, defaulting to `bookcarrier-box`.
- R4.2: `box deploy` shall, in this order:
  1. build and run the whole test suite, and stop at the first failure;
  2. copy `dist/`, `package.json`, `pnpm-lock.yaml` and the Termux host's scripts to `~/bookcarrier` on the box;
  3. run `pnpm install --prod` there;
  4. restart the service.
- R4.3: When any deploy step fails, `box` shall stop, say which step failed, and exit non-zero. When the failure happens before the restart, the running service is left as it was.
- R4.4: `box status` and `box logs [-f]` shall show the box's `bookcarrierctl status` and `logs`, with the same output and exit code.
- R4.5: `box shell` shall open an interactive SSH session on the box, starting in `~/bookcarrier`, without changing the alias.
- R4.6: `box` shall never copy `config.json`, the state files, the spool or any key to the box.

### R5 — Host-neutral daemon text

- R5.1: The startup message about missing binaries shall name the `PATH` without mentioning the LaunchAgent plist or any other host.
- R5.2: Code comments that explain behavior in launchd terms shall describe it in host-contract terms (supervisor, requested stop). No behavior change.

### R6 — macOS host moved

- R6.1: The macOS host's `bookcarrierctl`, plist template, SwiftBar plugin, tests and fixtures shall move to `hosts/macos/`, keeping their behavior. Their tests keep running in the suite on macOS.
- R6.2: `hosts/macos/README.md` shall hold the macOS guide now in the README (LaunchAgent, restart, control panel, SwiftBar), with the new paths.
- R6.3: The macOS guide shall say how to update an existing install after the move: re-run `bookcarrierctl install` and `menubar install` from the new path, because the installed plist and SwiftBar plugin point to the old ones.

### R7 — Documentation

- R7.1: The top-level README (English and Spanish) shall:
  - describe running the bot in host-neutral terms;
  - link to `hosts/README.md`;
  - keep the bot features, configuration and the rest of its sections.
- R7.2: `hosts/termux/README.md` shall be the Termux install guide:
  - Termux and Termux:Boot from GitHub, and opening Termux:Boot once;
  - `pkg install nodejs-lts python clang make sqlite openssh termux-services` and `pip install fanficfare`;
  - the box settings: `sleep_timeout -1`, never sleeping the box with its remote, and HDMI-CEC auto-off disabled when it is plugged into a TV (_added 2026-12-14, L21_);
  - starting the runit supervisor after installing `termux-services`, before the first deploy (_added 2026-12-14, L21_);
  - an AO3 login in `personal.ini` for works restricted to registered users (_added 2026-12-14, L21_);
  - SSH: key-only `sshd` on the box, and the SSH alias on the dev machine;
  - the Kindle key with `chmod 600`, and the one-time registration of the Kindle's host key;
  - `config.json` with `sshKeyPath` inside the Termux home, and `personal.ini`, both `chmod 600`;
  - the first `box deploy` and `bookcarrierctl install`;
  - moving off another host first, so there are never two instances (409);
  - warnings: nothing in `~/storage`, and network `adb` on port 5555 is the most exposed point on the LAN.
- R7.3: `docs/specs/_principles.md` shall replace "Automatic startup with launchd" with "the host supervises the daemon and starts it at boot (see `hosts/`)".
- R7.4: The roadmap shall get a row 8 for this feature.

## Acceptance criteria

1. The whole suite passes on the Mac, with the macOS host's tests running from `hosts/macos/` and the new Termux tests (fakes for `sv`, `ssh`, `rsync`) passing.
2. The macOS host works from its new path: `install`, `status` and the SwiftBar plugin behave as before.
3. A `box deploy` with a failing test copies nothing to the box.
4. On the box: `bookcarrierctl install`, then `start`; `status` shows running with a PID and the queue counts.
5. `adb reboot`: the service comes back by itself.
6. `bookcarrierctl stop` (or `sv down`): the daemon exits 0 and is not relaunched.
7. A second instance on the same token: the box's daemon exits 1 and is relaunched only after 10 s.
8. Sleeping the box with the remote and waking it: the daemon resumes and the daily check catches up.
9. A link sent with the monitor off (the box in `Dreaming`) is delivered.
10. **48 h without intervention:** manual links answered and delivered; the daily check at the configured UTC time; no restarts other than the forced ones.
11. From the Mac, `box status` and `box logs` show the box's state and log; `box shell` opens in `~/bookcarrier` and leaving it returns to the Mac.
12. `BOOKCARRIER_BOX=other-alias box status` uses that alias.
13. `src/` has no host-specific text left (R5).

## Out of scope

- Other hosts (systemd, Docker): the contract makes them possible; none is built here.
- Node 26 and relaxing `engines` (L4).
- Building or testing on the box.
- Any change in daemon behavior.
- A SwiftBar menu for the box.
- Publishing prebuilt releases.
- Log rotation beyond `svlogd`'s defaults.
