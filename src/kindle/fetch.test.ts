import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchFromKindle } from "./fetch.js";
import { UploadConfigError, UploadFailedError, type SshTarget } from "./ssh.js";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}

let dir: string;
let target: SshTarget;
let child: FakeChild;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bookcarrier-fetch-"));
  const key = join(dir, "key");
  await writeFile(key, "k");
  await chmod(key, 0o600);
  target = { sshKeyPath: key, kindleUser: "root", kindleHost: "192.168.1.50", port: 2222, connectTimeoutSec: 7, timeoutMs: 60_000 };
  child = new FakeChild();
  spawnMock.mockReset();
  spawnMock.mockReturnValue(child);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function spawned(): Promise<void> {
  for (let i = 0; i < 200 && spawnMock.mock.calls.length === 0; i++) await new Promise((r) => setImmediate(r));
  expect(spawnMock).toHaveBeenCalled();
}

describe("fetchFromKindle", () => {
  it("runs ssh with the quoted path, writes the bytes after the mtime line, resolves the modified time", async () => {
    const dest = join(dir, "copy.pdf");
    const done = fetchFromKindle("/mnt/us/documents/it's here.pdf", dest, target);
    await spawned();
    const [bin, args] = spawnMock.mock.calls[0] as [string, string[]];
    expect(bin).toBe("ssh");
    expect(args.slice(0, 2)).toEqual(["-p", "2222"]);
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("root@192.168.1.50");
    const remote = args.at(-1) as string;
    expect(remote).toContain("cat '/mnt/us/documents/it'\\''s here.pdf'");
    child.stdout.write("1700000000\n");
    child.stdout.write(Buffer.from([1, 2, 3, 10, 4]));
    child.stdout.end();
    child.emit("close", 0, null);
    expect(await done).toEqual({ modifiedAt: 1_700_000_000_000 });
    expect([...(await readFile(dest))]).toEqual([1, 2, 3, 10, 4]);
  });

  it("an mtime line that is not a positive number (stat unsupported) → no modifiedAt, content intact", async () => {
    const dest = join(dir, "copy.pdf");
    const done = fetchFromKindle("/x/a.pdf", dest, target);
    await spawned();
    child.stdout.write("0\nabc");
    child.stdout.end();
    child.emit("close", 0, null);
    expect(await done).toEqual({});
    expect((await readFile(dest)).toString()).toBe("abc");
  });

  it("a non-zero exit rejects with UploadFailedError and writes nothing", async () => {
    const dest = join(dir, "copy.pdf");
    const done = fetchFromKindle("/x/a.pdf", dest, target);
    const failure = done.then(() => undefined, (e: unknown) => e);
    await spawned();
    child.stderr.write("Host is down\n");
    child.stdout.end();
    child.emit("close", 255, null);
    expect(await failure).toBeInstanceOf(UploadFailedError);
    await expect(readFile(dest)).rejects.toThrow();
  });

  it("an unusable key rejects with UploadConfigError before launching ssh", async () => {
    await expect(fetchFromKindle("/x/a.pdf", join(dir, "c"), { ...target, sshKeyPath: join(dir, "nokey") })).rejects.toBeInstanceOf(
      UploadConfigError,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
