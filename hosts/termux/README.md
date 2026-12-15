# Bookcarrier on an Android TV box (Termux)

[🇬🇧 English](./README.md) · [🇪🇸 Español](./README.es.md)

This host runs the daemon 24/7 on an Android TV box under [Termux](https://termux.dev). A runit service supervises it, Termux:Boot starts it after a reboot, and you build and deploy from your dev machine with `hosts/termux/bin/box`. It meets the [host contract](../README.md) and was tested on a Mi Box S (1st gen, Android 9, 32-bit ARM, Wi-Fi only).

```
dev machine ──pnpm build + pnpm test──▶ box deploy ──rsync + ssh──▶ box: ~/bookcarrier ──runit──▶ node dist/index.js
```

Why the build happens on the dev machine: TypeScript 7 has no binary for Termux (`process.platform` is `android`), so `pnpm build` fails on the box. The box only gets `dist/`, `package.json`, `pnpm-lock.yaml` and `hosts/termux/`, then runs `pnpm install --prod` (the production dependencies are plain JavaScript).

## Before you start

- **Stop any other Bookcarrier first** (for example the macOS LaunchAgent: `bookcarrierctl uninstall` on the Mac, see the [macOS guide](../macos/README.md)). Two instances with the same bot token fail with Telegram's `409 Conflict` and loop.
- You need `adb` on the dev machine to change the box's settings, and `rsync` and `ssh` for the deploy.
- The dev machine needs the repo with its dependencies installed (`pnpm install`). The config file is not made there: it lives on the box (step 7).

## 1. Install Termux and Termux:Boot

1. Install **Termux** and **Termux:Boot** from their GitHub releases, both from the same source: they share a signing key, so mixing sources breaks Termux:Boot. Play Protect flags Termux:Boot as unsafe when you install it; that is expected.
2. **Open Termux:Boot once.** Android does not send the boot notice to an app that was never opened.

## 2. Box settings

Run this from the dev machine, with `adb` connected to the box:

```bash
adb shell settings put secure sleep_timeout -1     # never sleep by timeout (the default is 3 h)
adb shell settings put global hdmi_control_auto_device_off_enabled 0   # do not sleep when the TV turns off (HDMI-CEC)
```

- **Never put the box to sleep with its remote's power button.** A sleeping box suspends the CPU and turns Wi-Fi off, even with Termux's wake lock: the daemon freezes (it does not die) and the bot receives no links until the box wakes.
- **If the box is plugged into a TV**, turning the TV off sends it a standby order over HDMI-CEC, and the box goes to sleep. The second command above makes the box ignore it; the rest of CEC (for example, the TV remote) keeps working. If it still sleeps, turn CEC off completely (`adb shell settings put global hdmi_control_enabled 0`) or in the TV's settings (Anynet+, SimpLink, Bravia Sync…). Check: turn the TV off, wait a couple of minutes, and run `box status` from the dev machine.
- **Turn off only the monitor or TV**, with its own button. In the screen saver (`Dreaming`) the box keeps its CPU and network, and the daemon keeps working.

## 3. Install the packages

In Termux, on the box:

```bash
pkg install nodejs-lts python clang make sqlite openssh termux-services rsync
npm install -g pnpm@11
pip install fanficfare
```

- Use **`nodejs-lts`** (Node 24, which meets `engines`), **not `nodejs`**: that one installs Node 26, which this project does not support yet.
- `pip install fanficfare` compiles two C extensions (`brotli`, `apsw`) because there are no wheels for 32-bit Android. It takes several minutes, once. That is why `clang`, `make` and `sqlite` come first.
- `pnpm` is not part of `nodejs-lts`, and `rsync` must exist on both ends, so both are in the lists above.
- Close Termux completely ("Exit" in its notification) and reopen it. That refreshes the `PATH` and, the first time after installing `termux-services`, starts the runit supervisor (`runsvdir`); without it the first deploy fails at its last step with "the supervisor did not pick the service up". Check: `node -v`, `pnpm -v`, `fanficfare --version`, and `pgrep -a runsvdir` (it must print a line). If `runsvdir` is not running, start it with `source $PREFIX/etc/profile.d/start-services.sh`. After a reboot, the boot script starts it.

## 4. SSH into the box (key only)

Termux's `sshd` listens on port **8022**.

1. On the box, set a temporary login password with the `passwd` command, and note your user (`whoami`) and the box's IP (`ip -4 addr show wlan0`).
2. Start the server once: `sshd`.
3. From the dev machine, copy your public key: `ssh-copy-id -p 8022 <user>@<box-ip>`.
4. On the box, turn passwords off: set `PasswordAuthentication no` in `$PREFIX/etc/ssh/sshd_config`, then restart it: `pkill sshd; sshd`.
5. Check from the dev machine that the key still logs you in before you close the old session.

## 5. The SSH alias on the dev machine

`box` reaches the box through an SSH alias, so no IP, port or key is in the repo. Add this to `~/.ssh/config` on the dev machine:

```
Host bookcarrier-box
    HostName <box-ip>
    Port 8022
    User <termux-user>
    IdentityFile ~/.ssh/<your-key>
```

Then `ssh bookcarrier-box` must log you in. To use another alias name, set `BOOKCARRIER_BOX`:

```bash
BOOKCARRIER_BOX=my-box hosts/termux/bin/box status
```

Give the box a fixed IP in your router so the alias keeps working.

## 6. The Kindle's key and host key

On the box:

1. Put the SSH key that the Kindle accepts in `~/.ssh/`, for example `~/.ssh/kindle`, and run `chmod 600 ~/.ssh/kindle`. Use a key made only for the Kindle. (The daemon refuses a key with open permissions.)
2. Register the Kindle's host key **once**. The daemon connects with `BatchMode=yes`, so without this the first `scp` fails with "Host key verification failed". Connect by hand and answer `yes`:

   ```bash
   ssh -p 2222 -i ~/.ssh/kindle <kindleUser>@<kindleHost> echo ok
   ```

   Use the same port as `kindlePort` in the config (`2222` for KOReader's SSH server).

## 7. Config and FanFicFare settings

On the box (with an editor, or `scp -P 8022` from the dev machine: `box deploy` never copies these):

```bash
mkdir -p ~/.bookcarrier ~/.fanficfare
# create ~/.bookcarrier/config.json (see config.example.json in the repo and the main README)
chmod 600 ~/.bookcarrier/config.json
```

- In `config.json`, `sshKeyPath` must be a path **inside Termux's home**: `/data/data/com.termux/files/home/.ssh/kindle` (a leading `~` is also expanded).
- **AO3 login (`personal.ini`).** Some works are for registered AO3 users only. Without a login, FanFicFare fails with "Login Failed on non-interactive process", downloads nothing and exits 0, so the bot only says "finished but left no EPUB". Create `~/.fanficfare/personal.ini` on the box (or copy the one from your old host):

  ```ini
  [archiveofourown.org]
  username:YOUR_AO3_USER
  password:YOUR_AO3_PASSWORD
  is_adult:true
  ```

  Then `chmod 600 ~/.fanficfare/personal.ini`. FanFicFare reads it on every download, so no restart is needed. You can use an AO3 account made only for the bot.
- `dailyCheckTime` is in UTC, as always.
- **Moving from another host:** copy the config and your followed fics from the dev machine, then fix `sshKeyPath` on the box:

  ```bash
  # on the box first: mkdir -p ~/.bookcarrier ~/.fanficfare
  # then on the old host (the Mac), with the alias from step 5:
  scp ~/.bookcarrier/config.json ~/.bookcarrier/follows.json ~/.bookcarrier/daily-check.json bookcarrier-box:.bookcarrier/
  scp ~/.fanficfare/personal.ini bookcarrier-box:.fanficfare/    # only if you have one
  ```

  Do **not** copy `queue.json` or `spool/`: queued items point to EPUB paths on the old host. Wait until `/status` says the retry queue is empty before moving.

## 8. Remove the field-test files

If you tried Termux:Boot while testing the box, delete the test script and the probe it ran, so they do not run next to Bookcarrier:

```bash
rm ~/.termux/boot/start.sh ~/probe.sh
```

(Bookcarrier's own boot script is `~/.termux/boot/bookcarrier`, installed by `bookcarrierctl install`.)

## 9. First deploy

From the repo root on the dev machine:

```bash
hosts/termux/bin/box deploy
```

It builds, runs the whole test suite (a failure stops it before anything is sent), copies the files to a staging folder on the box, runs `pnpm install --prod --frozen-lockfile` there, swaps the new copy in as `~/bookcarrier` (the previous one stays as `~/bookcarrier.prev`), runs `bookcarrierctl install` and restarts the service. If a step fails it says `deploy failed at: <step>` and exits 1; before the swap, the running service is untouched.

Check it:

```bash
hosts/termux/bin/box status      # Bookcarrier: running (PID 12345) · 0 in retry queue
hosts/termux/bin/box logs
```

Then send a link to the bot.

## Daily use

From the dev machine, with `hosts/termux/bin/box`:

| Command | What it does |
| --- | --- |
| `box deploy` | Build, test, copy, install dependencies and restart (use it after any code change). |
| `box status [--porcelain]` | The box's `bookcarrierctl status`, with its exit code (0 if running, 3 otherwise). |
| `box logs [-f]` | The last 50 log lines; `-f` follows the log until `Ctrl+C`. |
| `box shell` | A shell on the box, starting in `~/bookcarrier`. |

On the box, `bookcarrierctl` is `~/bookcarrier/hosts/termux/bin/bookcarrierctl` (add `alias bookcarrierctl=~/bookcarrier/hosts/termux/bin/bookcarrierctl` to `~/.bashrc` if you like):

| Command | What it does | Exit |
| --- | --- | --- |
| `status [--porcelain]` | The state (`running` with its PID, `down`, `not-installed`) and the retry queue; `--porcelain` prints `state=`, `pid=`, `queue_items=`, `queue_download=` and `queue_send=`. | 0 if running, 3 otherwise |
| `start` | Starts the service. | 0 / 1 |
| `stop` | Stops it, and it stays down until `start`, a reboot, or the next `box deploy` (both bring it back up). | 0 / 1 |
| `restart` | Restarts it, and it comes back at once. | 0 / 1 |
| `install` | Puts the runit service and the boot script in place and starts it (every deploy runs it). | 0 / 1 |
| `uninstall` | Removes the service and the boot script. Keeps the config, state, spool and logs. | 0 |
| `logs [-f]` | The last 50 lines of the service log (`$PREFIX/var/log/sv/bookcarrier/current`); `-f` follows it. | `tail`'s |
| `help` | Prints the usage. | 0 |

An unknown command or option prints the usage and exits 2. If the service is not installed, `start`, `stop` and `restart` exit 1 with `Bookcarrier is not installed. Run: bookcarrierctl install`.

How the service behaves:

- A requested stop or restart makes the daemon exit 0. After `stop` it stays down; after `restart` or a deploy it is relaunched at once.
- Any other exit (for example 1 on a 409 or a bad token) is relaunched after 10 seconds.
- After a reboot the service comes back by itself (Termux:Boot starts the wake lock, `sshd` and runit's supervisor).
- After changing `~/.bookcarrier/config.json`, run `bookcarrierctl restart` (no deploy needed).
- `status` reads the queue from `~/.bookcarrier/queue.json`. If you set `queuePath` in `config.json`, also set `BOOKCARRIER_QUEUE_FILE` to the same path in the shell where you run it.

### Check the time zone once

`/status` and `/list` show times in the daemon's local time. After the first deploy, send `/status` and compare a time with the box's clock. If it shows UTC instead of your zone, the service did not get Termux's time zone: note it, it is a known follow-up (export `TZ` in `service/run`).

## Rolling back by hand

A deploy keeps the previous copy as `~/bookcarrier.prev`. If the new one misbehaves, on the box:

```bash
mv ~/bookcarrier ~/bookcarrier.bad
mv ~/bookcarrier.prev ~/bookcarrier
~/bookcarrier/hosts/termux/bin/bookcarrierctl restart
```

The next `box deploy` replaces `~/bookcarrier.prev`.

## Warnings

- **Store nothing in `~/storage`** (Android's shared storage, which other apps can read). Termux's home is private to the app; keep the keys, `config.json` and `personal.ini` there.
- **Network `adb` on port 5555 is the most exposed point** on your LAN: anyone on the network can use it. Turn it off when you are not administering the box.
- AO3 may answer `429` from the box, as from any host; the retry queue handles it (see the [main README](../../README.md#retry-queue)).

## Files in this host

```
bin/box             run from the dev machine: deploy, status, logs, shell
bin/bookcarrierctl  runs on the box: status, start, stop, restart, install, uninstall, logs
service/            the runit service: run, finish, log/run
boot/bookcarrier    the Termux:Boot script
test/               Vitest tests (with fake sv, ssh, rsync and pnpm)
```
