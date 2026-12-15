import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { appendTail, summarizeStderr } from "../shared/index.js";
import { assertKeyUsable, commonSshArgs, shellQuote, SSH_BIN, type SshTarget, UploadConfigError, UploadFailedError } from "./ssh.js";

/** A same-name file bigger than this is not copied back just to be compared (documents are ≤ 20 MB). */
const MAX_FETCH_BYTES = 64 * 1024 * 1024;

/**
 * Copies one file from the Kindle into `localPath` with `ssh … cat`, quoted like {@link existsOnKindle}
 * (a name with spaces or quotes is read byte for byte; no `scp` quoting modes involved). The remote
 * command first prints the file's modification time (`stat -c %Y`, which busybox may lack: then `0`),
 * a line that is stripped before writing. Resolves with `modifiedAt` (epoch ms) when it is known.
 *
 * Rejects like `existsOnKindle`: {@link UploadConfigError} for an unusable key (nothing launched) or a
 * missing `ssh`; {@link UploadFailedError} for a non-zero exit, a timeout or a file over the cap.
 * Nothing is written on a failure.
 */
export async function fetchFromKindle(
  remoteFilePath: string,
  localPath: string,
  target: SshTarget,
): Promise<{ modifiedAt?: number }> {
  await assertKeyUsable(target.sshKeyPath);
  const quoted = shellQuote(remoteFilePath);
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      SSH_BIN,
      [
        "-p",
        String(target.port),
        ...commonSshArgs(target),
        `${target.kindleUser}@${target.kindleHost}`,
        `(stat -c %Y ${quoted} 2>/dev/null || echo 0); cat ${quoted}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let received = 0;
    let stderrTail = "";
    let settled = false;

    function finish(settle: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    }
    const fail = (reason: "exit-code" | "timeout", message: string): void => {
      child.kill("SIGKILL");
      finish(() => reject(new UploadFailedError(reason, message, stderrTail)));
    };

    const timer = setTimeout(
      () => fail("timeout", `${SSH_BIN} did not finish within ${target.timeoutMs} ms and was killed`),
      target.timeoutMs,
    );
    child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      received += buf.length;
      if (received > MAX_FETCH_BYTES) return fail("exit-code", `the file on the Kindle is over ${MAX_FETCH_BYTES} bytes`);
      chunks.push(buf);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrTail = appendTail(stderrTail, chunk);
    });
    child.on("error", (err) =>
      finish(() =>
        reject(
          new UploadConfigError("binary-not-found", `could not launch "${SSH_BIN}" (${err.message}); is it installed and on the PATH?`, {
            cause: err,
          }),
        ),
      ),
    );
    child.on("close", (code, signal) => {
      if (code === 0) return finish(() => resolve(Buffer.concat(chunks)));
      const how = code === null ? `was killed by ${signal ?? "a signal"}` : `exited with code ${code}`;
      const summary = summarizeStderr(stderrTail, 2);
      finish(() =>
        reject(new UploadFailedError("exit-code", `${SSH_BIN} ${how}${summary === "" ? "" : `: ${summary}`}`, stderrTail)),
      );
    });
  });

  const newline = bytes.indexOf(0x0a);
  const seconds = newline < 0 ? 0 : Number(bytes.toString("utf8", 0, newline).trim());
  await writeFile(localPath, bytes.subarray(newline + 1));
  return Number.isSafeInteger(seconds) && seconds > 0 ? { modifiedAt: seconds * 1000 } : {};
}
