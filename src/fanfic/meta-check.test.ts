import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadLaunchError } from "./downloader.js";
import { fetchFicMeta, type MetaResult } from "./meta-check.js";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

const URL_ = "https://archiveofourown.org/works/65164981";
const DIR = "/tmp/bookcarrier-meta-test";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}

let child: FakeChild;

beforeEach(() => {
  child = new FakeChild();
  spawnMock.mockReturnValue(child);
});
afterEach(() => {
  vi.useRealTimers();
  spawnMock.mockReset();
});

const run = (timeoutMs = 60_000) =>
  fetchFicMeta(URL_, DIR, { timeoutMs, workId: "65164981", fallbackTitle: "Fallback" });

/** Runs a fake process to completion and returns the result. */
async function finish(stdout: string, stderr = "", code: number | null = 0): Promise<MetaResult> {
  const promise = run();
  child.stdout.write(stdout);
  child.stderr.write(stderr);
  await new Promise((r) => setImmediate(r));
  child.emit("close", code, null);
  return promise;
}

const json = (fields: Record<string, unknown>) => JSON.stringify({ title: "T", author: "A", ...fields });

describe("fetchFicMeta — launch (R5.1, criterion 7)", () => {
  it("passes exactly the meta-only arguments, cwd and ignored stdin", () => {
    void run().catch(() => {});
    const [bin, args, options] = spawnMock.mock.calls[0] ?? [];
    expect(bin).toBe("fanficfare");
    expect(args).toEqual([URL_, "-m", "-j", "-z", "--no-output", "--non-interactive"]);
    expect(options).toEqual({ cwd: DIR, stdio: ["ignore", "pipe", "pipe"] });
  });

  it("never asks for a download", () => {
    void run().catch(() => {});
    const args: string[] = spawnMock.mock.calls[0]?.[1] ?? [];
    for (const flag of ["-f", "-o", "--json-meta-file"]) expect(args).not.toContain(flag);
  });
});

describe("fetchFicMeta — meta (R5.4, R5.5)", () => {
  it.each([
    [12, 12],
    ["12", 12],
    ["1,204", 1204],
  ])("numChapters %j → %i", async (raw, chapters) => {
    const result = await finish(json({ numChapters: raw, status: "Completed" }));
    expect(result).toEqual({
      kind: "meta",
      meta: { workId: "65164981", url: URL_, title: "T", author: "A", chapters, status: "completed" },
    });
  });

  it.each([
    ["Completed", "completed"],
    ["In-Progress", "in-progress"],
    ["Whatever", "unknown"],
  ])("status %s → %s", async (status, expected) => {
    const result = await finish(json({ numChapters: "3", status }));
    expect(result.kind === "meta" && result.meta.status).toBe(expected);
  });

  it("tolerates leading noise before the first {", async () => {
    const result = await finish(`some noise\n${json({ numChapters: "4" })}\n`);
    expect(result.kind === "meta" && result.meta.chapters).toBe(4);
  });

  it.each([[{ numChapters: 0 }], [{ numChapters: "abc" }], [{}]])(
    "exit 0 with JSON %j → unusable, not gone",
    async (fields) => {
      expect((await finish(json(fields))).kind).toBe("unusable");
    },
  );

  it("a title containing the deleted-work phrase is still meta", async () => {
    const result = await finish(json({ title: "Story does not exist: (x)", numChapters: "2" }));
    expect(result.kind).toBe("meta");
  });
});

describe("fetchFicMeta — gone and unusable (R8.1, R8.2, criteria 13, 24)", () => {
  it("exit 0, no JSON, Story does not exist → gone", async () => {
    expect(await finish(`Story does not exist: (${URL_})\n`)).toEqual({ kind: "gone" });
  });

  it.each([
    "Adult check required: use is_adult",
    "Login Failed on non-interactive process. Set username and password",
    "",
  ])("exit 0, no JSON, %j → unusable, never gone", async (stdout) => {
    expect((await finish(stdout)).kind).toBe("unusable");
  });

  it("R3-false-gone-on-unparseable-json: JSON with a deleted-work title followed by trailing output is never gone", async () => {
    const out = `${json({ title: "Story does not exist: (x)", summary: "see (404)", numChapters: "2" })}\nsome trailing note\n`;
    expect((await finish(out)).kind).toBe("unusable");
  });

  it("R3-false-gone-on-unparseable-json: earlier noise with a { and a deleted-work phrase is never gone", async () => {
    const out = `warn {x}\nStory does not exist: (${URL_})\n`;
    expect((await finish(out)).kind).toBe("unusable");
  });

  it("stdout above 1 MiB → unusable", async () => {
    const promise = run();
    child.stdout.write("x".repeat(1024 * 1024 + 1));
    await new Promise((r) => setImmediate(r));
    child.emit("close", 0, null);
    expect((await promise).kind).toBe("unusable");
  });
});

describe("fetchFicMeta — encoding", () => {
  it("R3-utf8-chunk-split: a multi-byte character split across two chunks survives", async () => {
    const bytes = Buffer.from(json({ title: "Café ☕ 猫", author: "Zoë", numChapters: "2" }), "utf8");
    const cut = bytes.indexOf(Buffer.from("é")) + 1; // inside the 2-byte é
    const promise = run();
    child.stdout.write(bytes.subarray(0, cut));
    await new Promise((r) => setImmediate(r));
    child.stdout.write(bytes.subarray(cut));
    await new Promise((r) => setImmediate(r));
    child.emit("close", 0, null);
    const result = await promise;
    expect(result.kind === "meta" && [result.meta.title, result.meta.author]).toEqual(["Café ☕ 猫", "Zoë"]);
  });
});

describe("fetchFicMeta — failures (R9.1, R5.9, criteria 14, 23)", () => {
  it.each([
    ["HTTPErrorFFF: HTTP Error in FFF '429 Client Error: Too Many Requests'(429)", "rate-limited"],
    ["HTTPErrorFFF: HTTP Error in FFF '403 Forbidden'(403)", "http-error"],
    ["HTTPErrorFFF: HTTP Error in FFF 'error'(503)", "http-error"],
    ["requests.exceptions.ConnectionError: Max retries exceeded: Name or service not known", "network"],
    ["Traceback (most recent call last):\nKeyError: 'x'", "other"],
  ])("exit 1 with %j → failed/%s", async (stderr, failure) => {
    const result = await finish("", stderr, 1);
    expect(result).toMatchObject({ kind: "failed", failure });
    expect(result.kind === "failed" && result.detail).toEqual(expect.any(String));
  });

  it("exit 1 with a deleted-work text on stderr → gone (defensive)", async () => {
    expect(await finish("", "StoryDoesNotExist: x", 1)).toEqual({ kind: "gone" });
  });

  it("R4-stderr-gone-nonzero: a bare (404) in stderr on a non-zero exit is failed, never gone", async () => {
    const result = await finish("", "HTTPErrorFFF: HTTP Error in FFF 'Not Found'(404)", 1);
    expect(result).toMatchObject({ kind: "failed", failure: "http-error" });
  });

  it("R4-stderr-gone-nonzero: a (410) in an unrelated stderr is failed, never gone", async () => {
    expect((await finish("", "Traceback\nValueError: bad value (410)", 1)).kind).toBe("failed");
  });

  it("a timeout kills the process and is failed/network", async () => {
    vi.useFakeTimers();
    const promise = fetchFicMeta(URL_, DIR, { timeoutMs: 1000, workId: "1", fallbackTitle: "F" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(await promise).toMatchObject({ kind: "failed", failure: "network" });
  });

  it("spawn error (ENOENT) rejects with DownloadLaunchError", async () => {
    const promise = run();
    child.emit("error", new Error("spawn fanficfare ENOENT"));
    await expect(promise).rejects.toBeInstanceOf(DownloadLaunchError);
  });
});
