import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TERMUX = resolve(import.meta.dirname, "..");
const RUN = join(TERMUX, "service", "run");
const FINISH = join(TERMUX, "service", "finish");
const LOG_RUN = join(TERMUX, "service", "log", "run");
const BOOT = join(TERMUX, "boot", "bookcarrier");
const SHEBANG = "#!/data/data/com.termux/files/usr/bin/sh\n";

let root: string;
let home: string;
let prefix: string;
let fake: string;

function writeExecutable(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

/** A fake that appends its name and arguments to $FAKE_DIR/calls.log. */
function recorder(name: string, extra = ""): string {
  return `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "$FAKE_DIR/calls.log"\n${extra}`;
}

function calls(): string[] {
  const path = join(fake, "calls.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

function sh(
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
  cwd: string = root,
): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync("sh", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      HOME: home,
      PREFIX: prefix,
      FAKE_DIR: fake,
      PATH: `${join(fake, "bin")}:/usr/bin:/bin`,
      ...env,
    },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bookcarrier-service-"));
  home = join(root, "home");
  prefix = join(root, "prefix");
  fake = join(root, "fake");
  mkdirSync(home, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  mkdirSync(join(fake, "bin"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("service scripts", () => {
  it("start with the Termux shell and are executable", () => {
    for (const file of [RUN, FINISH, LOG_RUN, BOOT]) {
      expect(readFileSync(file, "utf8").startsWith(SHEBANG), file).toBe(true);
      expect(statSync(file).mode & 0o111, file).not.toBe(0);
    }
  });
});

describe("finish", () => {
  beforeEach(() => {
    writeExecutable(join(fake, "sv"), recorder("sv"));
    writeExecutable(join(fake, "sleep"), recorder("sleep"));
  });

  const env = (): Record<string, string> => ({
    BOOKCARRIER_SV: join(fake, "sv"),
    BOOKCARRIER_SLEEP: join(fake, "sleep"),
  });

  it("with exit code 0 calls nothing (no `sv down`, no sleep) and exits 0, so `sv restart` still relaunches", () => {
    const result = sh(FINISH, ["0", "0"], env());
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls()).toEqual([]);
  });

  it("with exit code 1 sleeps 10 and does not call sv", () => {
    const result = sh(FINISH, ["1", "0"], env());
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls()).toEqual(["sleep 10"]);
  });

  it("with exit code -1 (killed by a signal) sleeps 10 and does not call sv", () => {
    const result = sh(FINISH, ["-1", "9"], env());
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls()).toEqual(["sleep 10"]);
  });
});

describe("run", () => {
  it("runs `node dist/index.js` from $HOME/bookcarrier with stderr on stdout", () => {
    mkdirSync(join(home, "bookcarrier"), { recursive: true });
    writeExecutable(
      join(fake, "bin", "node"),
      recorder("node", `echo "cwd=$(pwd -P)"\necho "warning" >&2\n`),
    );
    const result = sh(RUN);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`cwd=${realpathSync(join(home, "bookcarrier"))}\nwarning\n`);
    expect(calls()).toEqual(["node dist/index.js"]);
  });

  it("exits 1 without calling node when $HOME/bookcarrier is missing", () => {
    writeExecutable(join(fake, "bin", "node"), recorder("node"));
    const result = sh(RUN);
    expect(result.code).toBe(1);
    expect(calls()).toEqual([]);
  });
});

describe("log/run", () => {
  it("creates the log directory and execs `svlogd -tt` on it", () => {
    writeExecutable(join(fake, "bin", "svlogd"), recorder("svlogd"));
    const result = sh(LOG_RUN);
    const dir = join(prefix, "var", "log", "sv", "bookcarrier");
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(calls()).toEqual([`svlogd -tt ${dir}`]);
  });
});

describe("boot script", () => {
  it("takes the wake lock, starts sshd, then sources start-services.sh", () => {
    writeExecutable(join(fake, "bin", "termux-wake-lock"), recorder("termux-wake-lock"));
    writeExecutable(join(fake, "bin", "sshd"), recorder("sshd"));
    writeExecutable(
      join(prefix, "etc", "profile.d", "start-services.sh"),
      `printf 'start-services sourced\\n' >> "$FAKE_DIR/calls.log"\n`,
    );
    const result = sh(BOOT);
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls()).toEqual(["termux-wake-lock ", "sshd ", "start-services sourced"]);
  });
});
