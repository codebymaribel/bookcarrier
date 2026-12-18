import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TERMUX = resolve(import.meta.dirname, "..");
const SCRIPT = join(TERMUX, "bin", "bookcarrierctl");

const USAGE = `Usage: bookcarrierctl <command>

Commands:
  status [--porcelain]     Show the service state and the retry queue size
  start                    Start the service
  stop                     Stop the service (it is not relaunched until start)
  restart                  Restart the service (e.g. after a deploy)
  install                  Install the runit service and the boot script, and start it
  uninstall                Remove the service and the boot script (keeps config, state, spool and logs)
  logs [-f|--follow]       Show the last lines of the service log; -f keeps following it
  help                     Show this help
`;

const NOT_INSTALLED = "Bookcarrier is not installed. Run: bookcarrierctl install\n";
const RUNNING = "run: bookcarrier: (pid 123) 45s; run: log: (pid 99) 45s\n";
const DOWN = "down: bookcarrier: 12s, normally up; run: log: (pid 99) 45s\n";

type Result = { code: number | null; stdout: string; stderr: string };

let root: string;
let home: string;
let prefix: string;
let fake: string;

function writeExecutable(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function recorder(name: string, extra = ""): string {
  return `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_DIR/${name}.log"
if [ -f "$FAKE_DIR/exit.${name}" ]; then exit "$(cat "$FAKE_DIR/exit.${name}")"; fi
${extra}exit 0
`;
}

const FAKE_SV = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_DIR/sv.log"
if [ "$1" = "status" ]; then
  if [ -f "$FAKE_DIR/status.out" ]; then cat "$FAKE_DIR/status.out"; fi
  exit 0
fi
if [ -f "$FAKE_DIR/exit.sv.$1" ]; then exit "$(cat "$FAKE_DIR/exit.sv.$1")"; fi
exit 0
`;

function run(args: string[], env: Record<string, string | undefined> = {}): Result {
  const full: Record<string, string> = {
    HOME: home,
    PREFIX: prefix,
    FAKE_DIR: fake,
    PATH: `${join(fake, "bin")}:/usr/bin:/bin`,
    BOOKCARRIER_SV: join(fake, "sv"),
    BOOKCARRIER_SLEEP: join(fake, "sleep"),
    BOOKCARRIER_TAIL: join(fake, "tail"),
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete full[key];
    else full[key] = value;
  }
  const result = spawnSync(SCRIPT, args, { cwd: root, env: full, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function lines(name: string): string[] {
  const path = join(fake, `${name}.log`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

const serviceDir = (): string => join(prefix, "var", "service", "bookcarrier");
const bootFile = (): string => join(home, ".termux", "boot", "bookcarrier");
const logFile = (): string => join(prefix, "var", "log", "sv", "bookcarrier", "current");

function markInstalled(status: string): void {
  mkdirSync(serviceDir(), { recursive: true });
  writeFileSync(join(fake, "status.out"), status);
}

function writeQueue(content: string): void {
  mkdirSync(join(home, ".bookcarrier"), { recursive: true });
  writeFileSync(join(home, ".bookcarrier", "queue.json"), content);
}

const queueOf = (...stages: string[]): string =>
  JSON.stringify({ version: 1, items: stages.map((stage) => ({ stage })) });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bookcarrier-ctl-"));
  home = join(root, "home");
  prefix = join(root, "prefix");
  fake = join(root, "fake");
  mkdirSync(home, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  mkdirSync(join(fake, "bin"), { recursive: true });
  writeExecutable(join(fake, "sv"), FAKE_SV);
  writeExecutable(join(fake, "sleep"), recorder("sleep"));
  writeExecutable(join(fake, "tail"), recorder("tail", 'echo "tail output"\n'));
  // The real node reads the queue.
  symlinkSync(process.execPath, join(fake, "bin", "node"));
  // Fakes that must never be called (R3.6).
  writeExecutable(join(fake, "bin", "plutil"), recorder("plutil"));
  writeExecutable(join(fake, "bin", "launchctl"), recorder("launchctl"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("status", () => {
  it("running with a mixed queue: human line, exit 0", () => {
    markInstalled(RUNNING);
    writeQueue(queueOf("download", "upload", "upload"));
    expect(run(["status"])).toEqual({
      code: 0,
      stdout: "Bookcarrier: running (PID 123) · 3 in retry queue (1 to download · 2 to send)\n",
      stderr: "",
    });
    expect(lines("sv")).toEqual(["status bookcarrier"]);
  });

  it("--porcelain prints the stable keys", () => {
    markInstalled(RUNNING);
    writeQueue(queueOf("download", "upload", "upload"));
    expect(run(["status", "--porcelain"])).toEqual({
      code: 0,
      stdout: "state=running\npid=123\nqueue_items=3\nqueue_download=1\nqueue_send=2\n",
      stderr: "",
    });
  });

  it("down: state down, exit 3", () => {
    markInstalled(DOWN);
    expect(run(["status"])).toEqual({
      code: 3,
      stdout: "Bookcarrier: down · 0 in retry queue\n",
      stderr: "",
    });
    expect(run(["status", "--porcelain"])).toEqual({
      code: 3,
      stdout: "state=down\npid=-\nqueue_items=0\nqueue_download=0\nqueue_send=0\n",
      stderr: "",
    });
  });

  it("no service directory: not-installed, exit 3, sv not called", () => {
    expect(run(["status", "--porcelain"])).toEqual({
      code: 3,
      stdout: "state=not-installed\npid=-\nqueue_items=0\nqueue_download=0\nqueue_send=0\n",
      stderr: "",
    });
    expect(run(["status"]).stdout).toBe("Bookcarrier: not-installed · 0 in retry queue\n");
    expect(lines("sv")).toEqual([]);
  });

  it("an sv answer it does not understand: state unknown, exit 3", () => {
    markInstalled("fail: bookcarrier: runsv not running\n");
    expect(run(["status", "--porcelain"])).toEqual({
      code: 3,
      stdout: "state=unknown\npid=-\nqueue_items=0\nqueue_download=0\nqueue_send=0\n",
      stderr: "",
    });
  });

  it("missing queue.json counts 0; an empty queue shows no breakdown", () => {
    markInstalled(RUNNING);
    writeQueue(queueOf());
    expect(run(["status"]).stdout).toBe("Bookcarrier: running (PID 123) · 0 in retry queue\n");
  });

  it("invalid queue.json counts ?", () => {
    markInstalled(RUNNING);
    writeQueue("{not json");
    expect(run(["status", "--porcelain"])).toEqual({
      code: 0,
      stdout: "state=running\npid=123\nqueue_items=?\nqueue_download=?\nqueue_send=?\n",
      stderr: "",
    });
    expect(run(["status"]).stdout).toBe("Bookcarrier: running (PID 123) · ? in retry queue\n");
  });

  it("unreadable queue.json counts ?", () => {
    markInstalled(RUNNING);
    writeQueue(queueOf("download"));
    chmodSync(join(home, ".bookcarrier", "queue.json"), 0o000);
    expect(run(["status", "--porcelain"]).stdout).toBe(
      "state=running\npid=123\nqueue_items=?\nqueue_download=?\nqueue_send=?\n",
    );
  });

  it("an unknown option: usage on stderr, exit 2", () => {
    expect(run(["status", "--bogus"])).toEqual({
      code: 2,
      stdout: "",
      stderr: `Unknown option: --bogus\n${USAGE}`,
    });
  });
});

describe("start, stop, restart", () => {
  it.each([
    ["start", "up", "Started.\n"],
    ["stop", "down", "Stopped. It will not restart until you run: bookcarrierctl start\n"],
    ["restart", "restart", "Restarted.\n"],
  ])("%s calls `sv %s bookcarrier`", (command, verb, message) => {
    markInstalled(RUNNING);
    expect(run([command])).toEqual({ code: 0, stdout: message, stderr: "" });
    expect(lines("sv")).toEqual([`${verb} bookcarrier`]);
  });

  it.each(["start", "stop", "restart"])("%s when not installed: message, exit 1, no sv call", (command) => {
    expect(run([command])).toEqual({ code: 1, stdout: "", stderr: NOT_INSTALLED });
    expect(lines("sv")).toEqual([]);
  });

  it("start fails when sv fails", () => {
    markInstalled(DOWN);
    writeFileSync(join(fake, "exit.sv.up"), "1");
    expect(run(["start"])).toEqual({
      code: 1,
      stdout: "",
      stderr: "Could not start Bookcarrier. Check: bookcarrierctl logs\n",
    });
  });
});

describe("install", () => {
  const modeOf = (path: string): number => statSync(path).mode & 0o777;

  it("copies the service and the boot script with mode 755, then calls sv up", () => {
    expect(run(["install"])).toEqual({
      code: 0,
      stdout: `Installed the service in ${serviceDir()} and the boot script in ${bootFile()}.\n`,
      stderr: "",
    });
    for (const file of ["run", "finish", join("log", "run")]) {
      expect(readFileSync(join(serviceDir(), file), "utf8")).toBe(
        readFileSync(join(TERMUX, "service", file), "utf8"),
      );
      expect(modeOf(join(serviceDir(), file))).toBe(0o755);
    }
    expect(readFileSync(bootFile(), "utf8")).toBe(readFileSync(join(TERMUX, "boot", "bookcarrier"), "utf8"));
    expect(modeOf(bootFile())).toBe(0o755);
    expect(lines("sv")).toEqual(["up bookcarrier"]);
  });

  it("is idempotent: a second run leaves the same files", () => {
    run(["install"]);
    const first = [readdirSync(serviceDir()).sort(), readFileSync(join(serviceDir(), "run"), "utf8")];
    const second = run(["install"]);
    expect(second.code).toBe(0);
    expect([readdirSync(serviceDir()).sort(), readFileSync(join(serviceDir(), "run"), "utf8")]).toEqual(first);
    expect(readdirSync(serviceDir()).sort()).toEqual(["finish", "log", "run"]);
    expect(modeOf(join(serviceDir(), "log", "run"))).toBe(0o755);
    expect(modeOf(bootFile())).toBe(0o755);
    expect(lines("sv")).toEqual(["up bookcarrier", "up bookcarrier"]);
  });

  it("a missing sv: message, exit 1, nothing copied", () => {
    expect(run(["install"], { BOOKCARRIER_SV: join(fake, "no-such-sv") })).toEqual({
      code: 1,
      stdout: "",
      stderr: "Cannot install: sv not found. Run: pkg install termux-services\n",
    });
    expect(existsSync(serviceDir())).toBe(false);
    expect(existsSync(bootFile())).toBe(false);
  });

  it("a missing node: message, exit 1, nothing copied", () => {
    expect(run(["install"], { BOOKCARRIER_NODE: join(fake, "no-such-node") })).toEqual({
      code: 1,
      stdout: "",
      stderr: "Cannot install: node not found. Run: pkg install nodejs-lts\n",
    });
    expect(existsSync(serviceDir())).toBe(false);
  });

  it("retries `sv up` while the supervisor picks the service up, then gives up with exit 1", () => {
    writeFileSync(join(fake, "exit.sv.up"), "1");
    const result = run(["install"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "Installed the files, but the supervisor did not pick the service up. Check: sv status bookcarrier, then run: bookcarrierctl start\n",
    );
    expect(lines("sv").length).toBe(10);
    expect(lines("sleep")).toEqual(Array(9).fill("1"));
  });
});

describe("uninstall", () => {
  it("calls sv down, removes the service and boot script, and keeps config, state and logs", () => {
    run(["install"]);
    writeFileSync(join(fake, "sv.log"), "");
    writeQueue(queueOf("download"));
    writeFileSync(join(home, ".bookcarrier", "config.json"), "{}");
    mkdirSync(dirname(logFile()), { recursive: true });
    writeFileSync(logFile(), "a log line\n");
    expect(run(["uninstall"])).toEqual({
      code: 0,
      stdout: "Uninstalled. Config, state, spool and logs were kept.\n",
      stderr: "",
    });
    expect(lines("sv")).toEqual(["down bookcarrier"]);
    expect(existsSync(serviceDir())).toBe(false);
    expect(existsSync(bootFile())).toBe(false);
    expect(readdirSync(join(home, ".bookcarrier")).sort()).toEqual(["config.json", "queue.json"]);
    expect(readFileSync(logFile(), "utf8")).toBe("a log line\n");
  });

  it("when not installed: message, exit 0, no sv call", () => {
    expect(run(["uninstall"])).toEqual({ code: 0, stdout: "Bookcarrier is not installed.\n", stderr: "" });
    expect(lines("sv")).toEqual([]);
  });
});

describe("logs", () => {
  beforeEach(() => {
    mkdirSync(dirname(logFile()), { recursive: true });
    writeFileSync(logFile(), "line\n");
  });

  it("shows the last 50 lines of current", () => {
    expect(run(["logs"])).toEqual({ code: 0, stdout: "tail output\n", stderr: "" });
    expect(lines("tail")).toEqual([`-n 50 ${logFile()}`]);
  });

  it.each(["-f", "--follow"])("%s follows the log with tail -F", (flag) => {
    expect(run(["logs", flag]).code).toBe(0);
    expect(lines("tail")).toEqual([`-F -n 50 ${logFile()}`]);
  });

  it("a missing log: message, exit 1, tail not called", () => {
    rmSync(logFile());
    expect(run(["logs"])).toEqual({
      code: 1,
      stdout: "",
      stderr: `No log found at ${logFile()}. Is Bookcarrier installed? Run: bookcarrierctl install\n`,
    });
    expect(lines("tail")).toEqual([]);
  });

  it("an unknown option: usage on stderr, exit 2", () => {
    expect(run(["logs", "--bogus"]).code).toBe(2);
  });
});

describe("help and dispatch", () => {
  it("help prints the usage and exits 0", () => {
    const result = run(["help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(USAGE);
  });

  it("an unknown command: usage on stderr, exit 2", () => {
    expect(run(["frobnicate"])).toEqual({
      code: 2,
      stdout: "",
      stderr: `Unknown command: frobnicate\n${USAGE}`,
    });
  });

  it("no command: usage on stderr, exit 2", () => {
    expect(run([])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  });
});

describe("no macOS tools (R3.6)", () => {
  it("never calls plutil or launchctl, and does not name them", () => {
    markInstalled(RUNNING);
    writeQueue(queueOf("upload"));
    for (const args of [["status"], ["start"], ["restart"], ["stop"], ["install"], ["uninstall"]]) run(args);
    expect(lines("plutil")).toEqual([]);
    expect(lines("launchctl")).toEqual([]);
    expect(readFileSync(SCRIPT, "utf8")).not.toMatch(/plutil|launchctl/);
  });
});
