import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { appendTail, summarizeStderr } from "../shared/index.js";
import { DownloadLaunchError, FANFICFARE_BIN } from "./downloader.js";
import { type FicMeta, parseFicMeta } from "./fic-meta.js";
import { type Ao3FailureKind, classifyAo3Failure, isStoryDoesNotExist } from "./failure.js";

/** Outcome of a meta-only run (design "meta-check.ts"). */
export type MetaResult =
  | { kind: "meta"; meta: FicMeta }
  | { kind: "gone" }
  | { kind: "unusable"; reason: string }
  | { kind: "failed"; failure: Ao3FailureKind; detail: string };

export type MetaCheckOptions = { timeoutMs: number; workId: string; fallbackTitle: string };

/** Largest stdout accepted; more is `unusable`. */
const STDOUT_MAX_BYTES = 1024 * 1024;

/** Parses the JSON object starting at the first `{`; `undefined` when there is none or it is invalid. */
function parseJsonFrom(stdout: string): unknown {
  const start = stdout.indexOf("{");
  if (start === -1) return undefined;
  try {
    return JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
}

function firstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
}

function interpret(stdout: string, opts: MetaCheckOptions, url: string): MetaResult {
  const raw = parseJsonFrom(stdout);
  if (raw !== undefined) {
    const meta = parseFicMeta(raw, { workId: opts.workId, url, fallbackTitle: opts.fallbackTitle });
    return meta === undefined
      ? { kind: "unusable", reason: "invalid or missing numChapters" }
      : { kind: "meta", meta };
  }
  // Gone only when stdout holds no JSON-looking text at all: a `{` that failed to parse (trailing
  // output, noise) is ambiguous and must never turn a live work into `gone` (R8.1, R8.2).
  if (!stdout.includes("{") && isStoryDoesNotExist(stdout)) return { kind: "gone" };
  const line = firstLine(stdout);
  return { kind: "unusable", reason: line === "" ? "empty output" : line };
}

/**
 * Reads a fic's metadata from AO3 with FanFicFare in meta-only mode: no chapters, no EPUB. Rejects
 * with {@link DownloadLaunchError} if the binary cannot be launched; a thrown error is never `gone`.
 */
export function fetchFicMeta(url: string, outDir: string, opts: MetaCheckOptions): Promise<MetaResult> {
  return new Promise<MetaResult>((resolve, reject) => {
    const child = spawn(FANFICFARE_BIN, [url, "-m", "-j", "-z", "--no-output", "--non-interactive"], {
      cwd: outDir,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let stdout = "";
    const decoder = new StringDecoder("utf8");
    let stdoutBytes = 0;
    let tooBig = false;
    let stderrTail = "";

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > STDOUT_MAX_BYTES) {
        tooBig = true;
        stdout = "";
        return;
      }
      stdout += typeof chunk === "string" ? chunk : decoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrTail = appendTail(stderrTail, chunk);
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() =>
        resolve({
          kind: "failed",
          failure: "network",
          detail: `${FANFICFARE_BIN} did not finish within ${opts.timeoutMs} ms and was killed`,
        }),
      );
    }, opts.timeoutMs);

    function finish(settle: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    }

    child.on("error", (err) => finish(() => reject(new DownloadLaunchError(FANFICFARE_BIN, err))));

    child.on("close", (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        if (isStoryDoesNotExist(stderrTail)) return finish(() => resolve({ kind: "gone" }));
        const how = code === null ? `was killed by ${signal ?? "a signal"}` : `exited with code ${code}`;
        const summary = summarizeStderr(stderrTail);
        const detail = `${FANFICFARE_BIN} ${how}${summary === "" ? "" : `: ${summary}`}`;
        return finish(() =>
          resolve({ kind: "failed", failure: classifyAo3Failure(`${stderrTail}\n${detail}`), detail }),
        );
      }
      stdout += decoder.end();
      if (tooBig) {
        return finish(() => resolve({ kind: "unusable", reason: "stdout above 1 MiB" }));
      }
      finish(() => resolve(interpret(stdout, opts, url)));
    });
  });
}
