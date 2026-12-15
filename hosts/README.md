# Hosts

The daemon in `src/` runs on any system that meets the host contract below. A **host** is the part that is specific to one system: how the daemon is started, kept alive and watched. Each host lives in its own folder here, and none of them needs changes in `src/`.

## Host contract

What the daemon guarantees, and what a host must provide. Each line names the source in `src/`, so a change there can be traced back to this contract.

- **Start:** run `node dist/index.js` from a built checkout, or from a deployed copy with production dependencies (`pnpm install --prod`), on Node `>=24.15.0 <25` (`engines` in `package.json`). Source: `src/index.ts`.
- **Exit code 0** is a requested stop (SIGINT or SIGTERM): the host must **not** relaunch it unless it asked for the restart itself. Source: `src/index.ts`.
- **Any other exit code** (for example 1 on a config error, a bad token or a 409) is a failure: the host should relaunch it after a delay, so a permanent error does not become a tight loop. Source: `src/index.ts`.
- **Logs** go to stdout (info) and stderr (warnings and errors); the host captures both. The daemon does not write log files. Source: `src/shared/logger.ts`.
- **Files:** config and state live in `~/.bookcarrier/` by default (`config.json`, `queue.json`, `follows.json`, `daily-check.json`, `spool/`); each path can be changed in `config.json`. Source: `src/shared/config.ts`.
- **Binaries on the `PATH`:** `fanficfare`, `ssh` and `scp`, in the `PATH` the host gives the daemon. A missing one is logged at startup, and the daemon still starts. Source: `src/app/binaries.ts`.
- **One instance per bot token:** a second instance polling the same bot makes both fail with Telegram's `409 Conflict`. Stop the old host before starting a new one.
- **The Kindle's SSH host key must be known beforehand:** the daemon runs `ssh` and `scp` with `BatchMode=yes`, so the first connection fails with "Host key verification failed" until the key is registered (connect once by hand and answer `yes`). Source: `src/kindle/ssh.ts`.

## Available hosts

| Host | What it is | Guide |
| --- | --- | --- |
| `macos` | A LaunchAgent that starts at login and relaunches the daemon after a crash, with the `bookcarrierctl` control script and a SwiftBar menu bar item. | [hosts/macos/README.md](./macos/README.md) · [Español](./macos/README.es.md) |
| `termux` | An Android TV box (tested on a Mi Box S) running Termux: a runit service started at boot by Termux:Boot, with its own `bookcarrierctl` and a `box` command to deploy from a dev machine. | [hosts/termux/README.md](./termux/README.md) · [Español](./termux/README.es.md) |

Another host (systemd, Docker, …) only needs to meet the contract above.
