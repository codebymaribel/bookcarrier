import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const BOX_SOURCE = resolve(import.meta.dirname, "..", "bin", "box");

const USAGE = `Usage: box <command>

Commands:
  deploy                  Build, test, copy to the box, install dependencies and restart the service
  status [--porcelain]    Show the box's bookcarrierctl status
  logs [-f|--follow]      Show the box's service log; -f keeps following it
  shell                   Open a shell on the box, in ~/bookcarrier
  help                    Show this help

The box is reached through the SSH alias in BOOKCARRIER_BOX (default: bookcarrier-box).
`;

const CTL = "~/bookcarrier/hosts/termux/bin/bookcarrierctl";

type Result = { code: number | null; stdout: string; stderr: string };

let root: string;
let repo: string;
let fake: string;
let box: string;

/**
 * A fake that records "<name> <args>" in calls.log and its cwd in cwd.<name>.log. It fails
 * (exit 1, message on stderr) when FAIL_ON is a substring of that line, and prints
 * $FAKE_DIR/<name>.out with exit code $FAKE_DIR/exit.<name> when those files exist.
 */
function fakeBinary(name: string): string {
  return `#!/bin/bash
line="${name} $*"
printf '%s\\n' "$line" >> "$FAKE_DIR/calls.log"
pwd -P >> "$FAKE_DIR/cwd.${name}.log"
case "$line" in *"\${FAIL_ON:-@@never@@}"*) echo "${name} failed" >&2; exit 1 ;; esac
if [ -f "$FAKE_DIR/${name}.out" ]; then cat "$FAKE_DIR/${name}.out"; fi
if [ -f "$FAKE_DIR/exit.${name}" ]; then exit "$(cat "$FAKE_DIR/exit.${name}")"; fi
exit 0
`;
}

function writeExecutable(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function run(
  args: string[],
  env: Record<string, string | undefined> = {},
  options: { cwd?: string } = {},
): Result {
  const full: Record<string, string> = {
    HOME: root,
    PATH: "/usr/bin:/bin",
    FAKE_DIR: fake,
    BOOKCARRIER_PNPM: join(fake, "pnpm"),
    BOOKCARRIER_SSH: join(fake, "ssh"),
    BOOKCARRIER_RSYNC: join(fake, "rsync"),
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete full[key];
    else full[key] = value;
  }
  const result = spawnSync(box, args, { cwd: options.cwd ?? root, env: full, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function calls(): string[] {
  const path = join(fake, "calls.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

function cwds(name: string): string[] {
  const path = join(fake, `cwd.${name}.log`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

const DEPLOY_CALLS = [
  "pnpm build",
  "pnpm test",
  "ssh bookcarrier-box rm -rf ~/.bookcarrier-deploy/next && mkdir -p ~/.bookcarrier-deploy/next",
  "rsync -a --relative dist package.json pnpm-lock.yaml hosts/termux bookcarrier-box:.bookcarrier-deploy/next/",
  "ssh bookcarrier-box cd ~/.bookcarrier-deploy/next && pnpm install --prod --frozen-lockfile",
  "ssh bookcarrier-box rm -rf ~/bookcarrier.prev && { [ ! -d ~/bookcarrier ] || mv ~/bookcarrier ~/bookcarrier.prev; } && mv ~/.bookcarrier-deploy/next ~/bookcarrier",
  `ssh bookcarrier-box ${CTL} install && ${CTL} restart`,
];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bookcarrier-box-")));
  // A minimal repo layout, so deploy never runs the real pnpm build or test.
  repo = join(root, "repo");
  fake = join(root, "fake");
  box = join(repo, "hosts", "termux", "bin", "box");
  mkdirSync(join(repo, "dist"), { recursive: true });
  writeFileSync(join(repo, "dist", "index.js"), "");
  writeFileSync(join(repo, "package.json"), "{}");
  writeFileSync(join(repo, "pnpm-lock.yaml"), "");
  mkdirSync(dirname(box), { recursive: true });
  copyFileSync(BOX_SOURCE, box);
  chmodSync(box, 0o755);
  mkdirSync(fake, { recursive: true });
  for (const name of ["pnpm", "ssh", "rsync"]) writeExecutable(join(fake, name), fakeBinary(name));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("deploy", () => {
  it("runs every step in order, from the repo root, announcing each one", () => {
    const result = run(["deploy"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(calls()).toEqual(DEPLOY_CALLS);
    expect(cwds("pnpm")).toEqual([repo, repo]);
    expect(cwds("rsync")).toEqual([repo]);
    expect(result.stdout).toBe(
      [
        "==> build",
        "==> tests",
        "==> prepare the box",
        "==> copy to the box",
        "==> install dependencies on the box",
        "==> swap the new copy in",
        "==> install the service and restart it",
        "Deployed to bookcarrier-box.",
        "",
      ].join("\n"),
    );
  });

  it("works from any directory", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    expect(run(["deploy"], {}, { cwd: elsewhere }).code).toBe(0);
    expect(cwds("pnpm")).toEqual([repo, repo]);
  });

  it("a failing build stops there: nothing after it runs", () => {
    const result = run(["deploy"], { FAIL_ON: "pnpm build" });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("pnpm failed\ndeploy failed at: build\n");
    expect(calls()).toEqual(["pnpm build"]);
  });

  it("a failing test run: deploy failed at tests, exit 1, no ssh or rsync call", () => {
    const result = run(["deploy"], { FAIL_ON: "pnpm test" });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("pnpm failed\ndeploy failed at: tests\n");
    expect(calls()).toEqual(["pnpm build", "pnpm test"]);
  });

  it("an unreachable box fails at the first ssh", () => {
    const result = run(["deploy"], { FAIL_ON: "ssh " });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("ssh failed\ndeploy failed at: prepare the box\n");
    expect(calls()).toEqual(DEPLOY_CALLS.slice(0, 3));
  });

  it("a failing rsync stops before the remote install", () => {
    const result = run(["deploy"], { FAIL_ON: "rsync " });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("rsync failed\ndeploy failed at: copy to the box\n");
    expect(calls()).toEqual(DEPLOY_CALLS.slice(0, 4));
  });

  it("a failing remote pnpm install stops before the swap and the restart", () => {
    const result = run(["deploy"], { FAIL_ON: "pnpm install" });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("ssh failed\ndeploy failed at: install dependencies on the box\n");
    expect(calls()).toEqual(DEPLOY_CALLS.slice(0, 5));
    expect(calls().join("\n")).not.toMatch(/bookcarrier\.prev|restart/);
  });

  it("a failing swap stops before install and restart", () => {
    const result = run(["deploy"], { FAIL_ON: "bookcarrier.prev" });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("ssh failed\ndeploy failed at: swap the new copy in\n");
    expect(calls()).toEqual(DEPLOY_CALLS.slice(0, 6));
  });

  it("a failing install/restart reports its step", () => {
    const result = run(["deploy"], { FAIL_ON: "bookcarrierctl install" });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("ssh failed\ndeploy failed at: install the service and restart it\n");
    expect(calls()).toEqual(DEPLOY_CALLS);
  });

  it("copies only dist, package.json, pnpm-lock.yaml and hosts/termux (never config, state or keys)", () => {
    run(["deploy"]);
    const rsync = calls().filter((line) => line.startsWith("rsync "));
    expect(rsync).toHaveLength(1);
    const args = (rsync[0] ?? "").split(" ").slice(1);
    expect(args).toEqual([
      "-a",
      "--relative",
      "dist",
      "package.json",
      "pnpm-lock.yaml",
      "hosts/termux",
      "bookcarrier-box:.bookcarrier-deploy/next/",
    ]);
    expect(rsync[0]).not.toMatch(/config\.json|\.bookcarrier\/|spool|\.pem|id_|key/);
  });

  it("uses the alias in BOOKCARRIER_BOX everywhere", () => {
    const result = run(["deploy"], { BOOKCARRIER_BOX: "other-alias" });
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("Deployed to other-alias.\n")).toBe(true);
    const remote = calls().filter((line) => /^(ssh|rsync) /.test(line));
    expect(remote).toHaveLength(5);
    for (const line of remote) {
      expect(line).toContain("other-alias");
      expect(line).not.toContain("bookcarrier-box");
    }
  });
});

describe("status", () => {
  it("defaults to the bookcarrier-box alias and passes stdout and exit 0 through", () => {
    writeFileSync(join(fake, "ssh.out"), "Bookcarrier: running (PID 1) · 0 in retry queue\n");
    expect(run(["status"])).toEqual({
      code: 0,
      stdout: "Bookcarrier: running (PID 1) · 0 in retry queue\n",
      stderr: "",
    });
    expect(calls()).toEqual([`ssh bookcarrier-box ${CTL} status`]);
  });

  it("passes --porcelain and exit code 3 through", () => {
    writeFileSync(join(fake, "ssh.out"), "state=down\n");
    writeFileSync(join(fake, "exit.ssh"), "3");
    expect(run(["status", "--porcelain"])).toEqual({ code: 3, stdout: "state=down\n", stderr: "" });
    expect(calls()).toEqual([`ssh bookcarrier-box ${CTL} status --porcelain`]);
  });

  it("uses BOOKCARRIER_BOX", () => {
    run(["status"], { BOOKCARRIER_BOX: "other-alias" });
    expect(calls()).toEqual([`ssh other-alias ${CTL} status`]);
  });

  it("an unknown option: usage on stderr, exit 2, no ssh call", () => {
    expect(run(["status", "--bogus"])).toEqual({
      code: 2,
      stdout: "",
      stderr: `Unknown option: --bogus\n${USAGE}`,
    });
    expect(calls()).toEqual([]);
  });
});

describe("logs", () => {
  it("runs the remote logs and passes its output and exit code through", () => {
    writeFileSync(join(fake, "ssh.out"), "log line\n");
    writeFileSync(join(fake, "exit.ssh"), "1");
    expect(run(["logs"])).toEqual({ code: 1, stdout: "log line\n", stderr: "" });
    expect(calls()).toEqual([`ssh bookcarrier-box ${CTL} logs`]);
  });

  it.each(["-f", "--follow"])("%s uses ssh -t", (flag) => {
    expect(run(["logs", flag]).code).toBe(0);
    expect(calls()).toEqual([`ssh -t bookcarrier-box ${CTL} logs -f`]);
  });

  it("an unknown option: usage on stderr, exit 2", () => {
    expect(run(["logs", "--bogus"]).code).toBe(2);
    expect(calls()).toEqual([]);
  });
});

describe("shell", () => {
  it("opens ssh -t in ~/bookcarrier with the box's login shell", () => {
    expect(run(["shell"])).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(calls()).toEqual(['ssh -t bookcarrier-box cd ~/bookcarrier && exec "${SHELL:-bash}" -l']);
  });

  it("uses BOOKCARRIER_BOX and passes the exit code through", () => {
    writeFileSync(join(fake, "exit.ssh"), "7");
    expect(run(["shell"], { BOOKCARRIER_BOX: "other-alias" }).code).toBe(7);
    expect(calls()[0]).toContain("ssh -t other-alias ");
  });
});

describe("help and dispatch", () => {
  it("help prints the usage and exits 0", () => {
    expect(run(["help"])).toEqual({ code: 0, stdout: "", stderr: USAGE });
  });

  it("an unknown command: usage on stderr, exit 2", () => {
    expect(run(["frobnicate"])).toEqual({
      code: 2,
      stdout: "",
      stderr: `Unknown command: frobnicate\n${USAGE}`,
    });
    expect(calls()).toEqual([]);
  });

  it("no command: usage on stderr, exit 2", () => {
    expect(run([])).toEqual({ code: 2, stdout: "", stderr: USAGE });
  });
});
