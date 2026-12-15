# Design — Feature 8: Hosts layer and the Termux host

Implements [requirements.md](./requirements.md) (approved 2026-12-11). Findings in [research.md](./research.md) and the [field report](./field-report.es.md). Project rules in [_principles.md](../_principles.md).

> **Status: design approved by the owner on 2026-12-11. Next: tasks.md.**

## Decisions from the research

- **Each host keeps the repo's relative layout.** A host's scripts live in `hosts/<name>/bin/` and find the repo root as `../../..` from the script. The macOS `bookcarrierctl` changes only this (`REPO` = three levels up, its templates next to it), so `dist/index.js` and `~/.bookcarrier` keep working. On the box, the deployed copy has the same shape: `~/bookcarrier/{dist,package.json,pnpm-lock.yaml,node_modules,hosts/termux}`. The Termux `bookcarrierctl` therefore runs from the same relative path on the box as in the repo.
- **Deploy stages, then swaps.** The box's live copy is untouched until everything is ready, so a failure before the restart leaves the running service as it was (R4.3):
  1. `rsync` into `~/.bookcarrier-deploy/next`;
  2. `pnpm install --prod --frozen-lockfile` there;
  3. two `mv` swap `~/bookcarrier` → `~/bookcarrier.prev` and `next` → `~/bookcarrier`;
  4. `install` refreshes the runit scripts;
  5. `restart`.

  `~/bookcarrier.prev` is kept, so a manual rollback is one swap.
- **The runit service is copied, not symlinked.** runsv creates `supervise/` inside the service directory. A symlink into `~/bookcarrier` would put it in the deployed tree, and the next swap would wipe it. `bookcarrierctl install` copies `run`, `finish` and `log/run` into `$PREFIX/var/service/bookcarrier/` and is idempotent, so every deploy re-runs it.
- **The runit scripts use Termux's absolute shell path** (`#!/data/data/com.termux/files/usr/bin/sh`), like the `termux-services` ones, because runsv `exec`s them directly. `bookcarrierctl` and `box` use `#!/usr/bin/env bash` (Termux's `termux-exec` resolves it). Both stay compatible with macOS's Bash 3.2, so their tests on the Mac are meaningful.
- **Every external binary is overridable by an env var**, as in the macOS host (`BOOKCARRIER_SV`, `BOOKCARRIER_SSH`, `BOOKCARRIER_RSYNC`, `BOOKCARRIER_PNPM`, `BOOKCARRIER_NODE`, `BOOKCARRIER_SLEEP`, `BOOKCARRIER_TAIL`), plus the directories (`PREFIX`, `HOME`). Tests run on the Mac with fakes, never with a real `sv`, box or network.
- **Two gaps in the field report, added to the Termux guide:**
  - **pnpm:** `nodejs-lts` ships `npm` but not `pnpm`. The guide adds `npm install -g pnpm@11`, matching `devEngines`.
  - **rsync:** it must exist on both ends. The guide adds `rsync` to the `pkg install` list.

  Both are to be confirmed on the box during the first deploy.
- **Boot script and the supervisor:** with `termux-services`, the supervisor (`runsvdir`) is started by `$PREFIX/etc/profile.d/start-services.sh`, which an interactive Termux shell sources. The boot script sources it explicitly after `termux-wake-lock` and `sshd`. The field report verified Termux:Boot with `sshd` and a test process, not `runsvdir`; criterion 5 (`adb reboot`) confirms it.

## Layout

```
hosts/
  README.md                 host contract (R1) + list of hosts
  macos/                    moved from bin/, launchd/, swiftbar/, test/ (R6)
    README.md, README.es.md  the macOS guide (from the top-level README)
    bin/bookcarrierctl
    launchd/com.codebymaribel.bookcarrier.plist
    swiftbar/bookcarrier.10s.sh.template
    test/{bookcarrierctl,launchd.plist,swiftbar-plugin}.test.ts, test/fixtures/
  termux/
    README.md, README.es.md  the Termux guide (R7.2)
    bin/bookcarrierctl       runs on the box (R3)
    bin/box                  runs on the dev machine (R4)
    service/run, service/finish, service/log/run   (R2.1–R2.3)
    boot/bookcarrier         Termux:Boot script (R2.4)
    test/{bookcarrierctl,box,service}.test.ts, test/fixtures/
```

The top-level `bin/`, `launchd/`, `swiftbar/` and `test/` are emptied and removed. `vitest.config.ts` adds `hosts/**/*.test.ts` to `include`, and `tsconfig.json` adds `hosts` to `include`. `tsconfig.build.json` is unchanged: hosts are not compiled into `dist/`.

## Modules

### `hosts/README.md` (R1)

The contract as a short list, one line per guarantee or need (R1.1). Each line names its source in `src/`, so a future change there can be traced:
- exit codes: `src/index.ts`;
- logs: `src/shared/logger.ts`;
- paths: `src/shared/config.ts`;
- binaries: `src/app/binaries.ts`.

Then a table of hosts (R1.2):
- `macos`: LaunchAgent with KeepAlive on failure, plus SwiftBar;
- `termux`: Android TV box with runit and Termux:Boot.

### `hosts/termux/service/run` (R2.1)

```sh
#!/data/data/com.termux/files/usr/bin/sh
exec 2>&1
cd "$HOME/bookcarrier" || exit 1
exec node dist/index.js
```

`run` inherits the `PATH` that runsvdir got from the Termux environment, which includes `$PREFIX/bin` (`node`, `fanficfare`, `ssh`, `scp`).

### `hosts/termux/service/finish` (R2.2, R2.3)

runit calls `finish <exit code> <signal>`; the exit code is `-1` when the process died by a signal.

- `0` → nothing. runit itself keeps a service down after `sv down` (want down) and relaunches it after `sv restart` (want up). Calling `sv down .` here would cancel every restart, including the deploy's (bug found during implementation, L12).
- Anything else → `sleep 10`, after which runsv relaunches (R2.3).

The delay and the binaries are overridable (`BOOKCARRIER_SLEEP`, `BOOKCARRIER_SV`) for the tests.

### `hosts/termux/service/log/run`

`exec svlogd -tt "$PREFIX/var/log/sv/bookcarrier"`, after `mkdir -p` of that directory. svlogd rotates by its defaults (out of scope to tune).

### `hosts/termux/boot/bookcarrier` (R2.4)

`termux-wake-lock`, then `sshd`, then `. "$PREFIX/etc/profile.d/start-services.sh"`. Installed by `bookcarrierctl install` as `~/.termux/boot/bookcarrier` (mode 755). It does not touch the report's test script `~/.termux/boot/start.sh`; the guide tells the owner to delete that one.

### `hosts/termux/bin/bookcarrierctl` (R3)

| Subcommand | Behavior |
| --- | --- |
| `status [--porcelain]` | `sv status bookcarrier` → `running` (with PID), `down`, `not-installed` (no service directory), or `unknown`. Queue counts: `node -e` over `~/.bookcarrier/queue.json`, giving `items download send`; a missing file means `0 0 0` and an unreadable one `? ? ?`, as on macOS. Human line as on macOS (R3.2). `--porcelain`: `state=`, `pid=`, `queue_items=`, `queue_download=`, `queue_send=`. Exit 0 if running, 3 otherwise. |
| `start` / `stop` / `restart` | `sv up` / `sv down` / `sv restart`. Not installed → message and exit 1. |
| `install` | Copy the service (and `log/`) to `$PREFIX/var/service/bookcarrier/` (mode 755), copy the boot script to `~/.termux/boot/bookcarrier`, then `sv up`. Idempotent. Fails with a clear message when `node` or `sv` is missing. |
| `uninstall` | `sv down`, remove the service directory and the boot script; keep `~/.bookcarrier` and the logs (R3.4). |
| `logs [-f]` | `tail -n 50` or `tail -F` of `$PREFIX/var/log/sv/bookcarrier/current`. A missing log → message and exit 1. |
| `help` | Usage; an unknown command → usage on stderr and exit 2, as on macOS. |

### `hosts/termux/bin/box` (R4)

- `ALIAS="${BOOKCARRIER_BOX:-bookcarrier-box}"` (R4.1). It runs from the repo root it resolves (`../../..`), so it works from any directory.
- `deploy` (R4.2, R4.3): each step is announced, and any failure prints `deploy failed at: <step>` and exits 1.
  1. `pnpm build`, then `pnpm test`.
  2. `ssh $ALIAS 'rm -rf ~/.bookcarrier-deploy/next && mkdir -p ~/.bookcarrier-deploy/next'`.
  3. `rsync -a --relative dist package.json pnpm-lock.yaml hosts/termux $ALIAS:.bookcarrier-deploy/next/`.
  4. `ssh $ALIAS 'cd ~/.bookcarrier-deploy/next && pnpm install --prod --frozen-lockfile'`.
  5. Swap: `rm -rf ~/bookcarrier.prev`; `[ -d ~/bookcarrier ] && mv ~/bookcarrier ~/bookcarrier.prev`; `mv ~/.bookcarrier-deploy/next ~/bookcarrier`.
  6. `~/bookcarrier/hosts/termux/bin/bookcarrierctl install`, then `restart`.

  Steps 1–4 never touch `~/bookcarrier`. Only `dist`, `package.json`, `pnpm-lock.yaml` and `hosts/termux` are sent (R4.6), and `rsync` gets explicit paths, so nothing else in the repo goes.
- `status [--porcelain]` / `logs [-f]` (R4.4): `ssh $ALIAS '~/bookcarrier/hosts/termux/bin/bookcarrierctl …'`, passing the exit code through. `logs -f` uses `ssh -t` so Ctrl-C reaches `tail`.
- `shell` (R4.5): `ssh -t $ALIAS 'cd ~/bookcarrier && exec "${SHELL:-bash}" -l'`. A missing `~/bookcarrier` (before the first deploy) → `cd` fails, and the message says to deploy first.

### `hosts/macos/` (R6)

- `bin/bookcarrierctl`: `resolve_repo` goes three levels up instead of one. The templates (`PLIST_TEMPLATE`, `PLUGIN_TEMPLATE`) resolve from the script's own host directory. Nothing else changes: same subcommands, output and exit codes.
- `swiftbar/…template`: `CTL` default becomes `__REPO__/hosts/macos/bin/bookcarrierctl`.
- `test/*.test.ts`: `REPO`, `SCRIPT` and the fake-repo builder follow the new paths. Every assertion stays as it is: this is the guard that the move changed no behavior (criterion 2).
- `README.md` / `README.es.md`: the current top-level sections, with paths updated and the R6.3 note on reinstalling the plist and plugin after the move:
  - "4. Run as a LaunchAgent";
  - "5. Restart the daemon";
  - "Control panel", including "Menu bar (SwiftBar)".

### `src/` (R5)

- `src/app/binaries.ts:61`: "(check EnvironmentVariables.PATH in the LaunchAgent plist)" → "(check the PATH the host gives the daemon; see hosts/README.md)". Its test asserts the new text.
- Comments at `src/index.ts:26` and `:37`, `src/app/daemon.ts:198` and `src/shared/logger.ts:18` say "the supervisor" or "the host" instead of launchd. No code change.

### Top-level docs (R7)

- `README.md` / `README.es.md`: "Setup" keeps the Telegram ID, the config file and "Run it" (`node dist/index.js`). "Run as a LaunchAgent", "Restart the daemon" and "Control panel" are replaced by "Run it 24/7: choose a host", which links to `hosts/README.md`. The layout tree adds `hosts/`. The log-rotation item in "Known limitations" no longer names `~/Library/Logs`. Roadmap row 8 is added (R7.4).
- `docs/specs/_principles.md:27`: the line from R7.3.

## Error handling, summarized

| Case | Behavior |
| --- | --- |
| Deploy: a test fails | Stops at step 1, nothing sent to the box (criterion 3) |
| Deploy: `rsync` or `pnpm install` fails on the box | Stops before the swap; `~/bookcarrier` and the service untouched |
| Deploy: alias unreachable | `ssh` fails at step 2, so it stops there |
| Deploy: swap fails half-way | Message names the step; `~/bookcarrier.prev` still holds the previous copy for a manual `mv` back |
| Daemon exits 0 after `stop` / `sv down` | runit keeps it down (`finish` does nothing) |
| Daemon exits 0 after `restart` / deploy | runit relaunches it at once |
| Daemon exits 1 (409, bad token) or dies by a signal | `finish` sleeps 10 s, runsv relaunches |
| `bookcarrierctl` on a box without the service | `status` → `not-installed`, exit 3; `start`/`stop`/`restart`/`logs` → message, exit 1 |
| `queue.json` unreadable | `status` shows `?` counts, as on macOS |

## Risk

- **Item 3 (changing a contract others consume):** the macOS host's paths change (`bin/bookcarrierctl` → `hosts/macos/bin/bookcarrierctl`). An installed plist or SwiftBar plugin points to the old path. Mitigation: unchanged behavior, pinned by the moved tests running unmodified except for paths; the R6.3 reinstall note in the guide. The owner leaves the Mac host before merging, so her own install is not affected.
- **Item 5 (delivery/environment):** a new deploy path to a real device. Mitigation: build and tests gate the deploy, the stage-then-swap step, the kept `.prev`, and the owner's forced cases and 48 h run on the box (criteria 4–10).
- `src/` changes only text and comments (R5).

## Testing approach

- `hosts/termux/test/service.test.ts`: `finish` with `0`, `1` and `-1`, through fake `sv` and `sleep` that record their calls. Asserts no call on 0 (L12), `sleep 10` otherwise, and the exit codes. `run` is checked structurally: it `exec`s `node dist/index.js` from `$HOME/bookcarrier` with stderr merged.
- `hosts/termux/test/bookcarrierctl.test.ts`, with a temp `HOME` and `PREFIX`, fake `sv` (canned `run:`/`down:`/missing outputs) and the real `node` for the queue count:
  - every subcommand: exit code, exact stdout and stderr, recorded `sv` calls;
  - `install` idempotent, copies with mode 755, boot script placed; `uninstall` keeps `~/.bookcarrier`;
  - porcelain keys.
- `hosts/termux/test/box.test.ts`, with fake `pnpm`, `ssh` and `rsync` that record their arguments and can fail on demand:
  - deploy order;
  - a failing test means no `ssh`/`rsync` call;
  - a failing `pnpm install` means no swap and no restart;
  - the exact `rsync` path list (no config or keys);
  - `BOOKCARRIER_BOX` used;
  - `status` and `logs` pass the exit code through;
  - `shell` uses `ssh -t` and `cd ~/bookcarrier`.
- `hosts/macos/test/*`: the existing tests with paths updated and no assertion changed.
- `src/app/binaries.test.ts`: the new message.
- Manual on the box: the Termux guide end to end, then criteria 4–10, including the 48 h run.

## What this design deliberately leaves out

- An automated rollback command: `~/bookcarrier.prev` plus one `mv` is documented instead.
- Tuning `svlogd` rotation.
- A systemd or Docker host.
