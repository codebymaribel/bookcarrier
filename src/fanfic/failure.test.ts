import { describe, expect, it } from "vitest";
import { DownloadFailedError, DownloadLaunchError } from "./downloader.js";
import { ao3FailureOf, classifyAo3Failure, classifyFailure, isRateLimited, isStoryDoesNotExist, isStoryGone } from "./failure.js";
import { UploadConfigError, UploadFailedError } from "../kindle/index.js";

const fff = (stderr: string) =>
  new DownloadFailedError("exit-code", `fanficfare exited with code 1: ${stderr}`, stderr);

describe("classifyFailure — downloads (R1.1, R1.2)", () => {
  it("a network timeout (the download was killed) → transient", () => {
    expect(classifyFailure(new DownloadFailedError("timeout", "timed out after 600s"))).toBe(
      "transient",
    );
  });

  it("AO3 429 → transient", () => {
    expect(classifyFailure(fff("urllib.error.HTTPError: HTTP Error 429: Too Many Requests"))).toBe(
      "transient",
    );
  });

  it("AO3 403 → transient", () => {
    expect(classifyFailure(fff("HTTPErrorFFF: HTTP Error in FFF '403 Forbidden'(403)"))).toBe(
      "transient",
    );
  });

  it("AO3 5xx (e.g. Cloudflare 525) → transient", () => {
    expect(classifyFailure(fff("HTTPErrorFFF: HTTP Error in FFF 'error'(525)"))).toBe("transient");
  });

  it("a network failure (DNS, connection refused) → transient", () => {
    expect(classifyFailure(fff("URLError: <urlopen error [Errno 8] nodename nor servname provided>"))).toBe(
      "transient",
    );
  });

  it("a nonexistent work → permanent", () => {
    expect(
      classifyFailure(fff("StoryDoesNotExist: Story does not exist: https://archiveofourown.org/works/1")),
    ).toBe("permanent");
  });

  it("a 404 from AO3 → permanent", () => {
    expect(classifyFailure(fff("HTTPErrorFFF: HTTP Error in FFF 'Not Found'(404)"))).toBe(
      "permanent",
    );
  });

  it("FanFicFare missing from the PATH (spawn 'error') → permanent", () => {
    expect(
      classifyFailure(new DownloadLaunchError("fanficfare", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))),
    ).toBe("permanent");
  });

  it("an exit 0 without a usable EPUB → permanent (retrying would produce the same)", () => {
    expect(classifyFailure(new DownloadFailedError("no-file", "left no EPUB"))).toBe("permanent");
    expect(classifyFailure(new DownloadFailedError("multiple-files", "left 2 EPUBs"))).toBe(
      "permanent",
    );
  });

  it("an exit code with an unrecognized error → transient (the window bounds the retries)", () => {
    expect(classifyFailure(fff("something odd happened"))).toBe("transient");
  });
});

describe("classifyFailure — uploads (R1.3, R1.4)", () => {
  it("scp launched but exited non-zero (Kindle unreachable) → transient", () => {
    expect(classifyFailure(new UploadFailedError("exit-code", "Operation timed out"))).toBe(
      "transient",
    );
  });

  it("scp killed by our timeout → transient", () => {
    expect(classifyFailure(new UploadFailedError("timeout", "timed out"))).toBe("transient");
  });

  it("scp missing from the PATH (spawn 'error') → permanent", () => {
    expect(classifyFailure(new UploadConfigError("binary-not-found", "scp not found"))).toBe(
      "permanent",
    );
  });

  it("SSH key missing or with open permissions → permanent", () => {
    expect(classifyFailure(new UploadConfigError("key-missing", "no key"))).toBe("permanent");
    expect(classifyFailure(new UploadConfigError("key-permissions-open", "0644"))).toBe("permanent");
  });
});

describe("classifyFailure — anything else", () => {
  it("an unexpected error (a bug, an I/O error) → permanent: it is reported, never retried", () => {
    expect(classifyFailure(new Error("boom"))).toBe("permanent");
    expect(classifyFailure("not even an error")).toBe("permanent");
  });
});

describe("isRateLimited (S2)", () => {
  it.each([
    "urllib.error.HTTPError: HTTP Error 429: Too Many Requests",
    "requests.exceptions.HTTPError: 429 Client Error: Too Many Requests for url: https://archiveofourown.org/works/1",
    "HTTPErrorFFF: HTTP Error in FFF 'Too Many Requests'(429)",
  ])("a FanFicFare 429 → true: %s", (stderr) => {
    expect(isRateLimited(fff(stderr))).toBe(true);
  });

  it("matches the message when the stderr is empty", () => {
    expect(isRateLimited(new DownloadFailedError("exit-code", "429 Client Error: Too Many Requests"))).toBe(true);
  });

  it.each([
    ["AO3 403", fff("HTTPErrorFFF: HTTP Error in FFF '403 Forbidden'(403)")],
    ["AO3 525", fff("HTTPErrorFFF: HTTP Error in FFF 'error'(525)")],
    ["a timeout", new DownloadFailedError("timeout", "timed out after 600s")],
    ["a work id containing 429", fff("StoryDoesNotExist: https://archiveofourown.org/works/14290")],
    ["an upload failure", new UploadFailedError("exit-code", "scp: Too Many Requests 429")],
    ["a plain error", new Error("429 Too Many Requests")],
  ])("%s → false", (_name, err) => {
    expect(isRateLimited(err)).toBe(false);
  });
});

describe("classifyAo3Failure (R9.1, R5.9)", () => {
  it.each([
    "HTTPErrorFFF: HTTP Error in FFF '429 Client Error: Too Many Requests for url: x'(429)",
    "429 Client Error: Too Many Requests",
    "Too Many Requests",
  ])("rate limit: %s", (text) => {
    expect(classifyAo3Failure(text)).toBe("rate-limited");
  });

  it.each([
    "HTTPErrorFFF: HTTP Error in FFF '403 Forbidden'(403)",
    "HTTPErrorFFF: HTTP Error in FFF 'error'(503)",
    "FailedToDownload: you don't have permission to access this page",
  ])("http error: %s", (text) => {
    expect(classifyAo3Failure(text)).toBe("http-error");
  });

  it("a work id containing 429 is not rate-limited", () => {
    expect(classifyAo3Failure("Error fetching https://archiveofourown.org/works/14291429/navigate")).toBe("other");
  });

  it.each([
    "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='archiveofourown.org')",
    "requests.exceptions.ReadTimeout: read timed out",
    "requests.exceptions.SSLError: bad handshake",
    "Max retries exceeded with url: /works/1",
    "Name or service not known",
    "nodename nor servname provided, or not known",
    "Network is unreachable",
    "Connection reset by peer",
  ])("network: %s", (text) => {
    expect(classifyAo3Failure(text)).toBe("network");
  });

  it("an unknown traceback is other, not network", () => {
    expect(classifyAo3Failure("Traceback (most recent call last):\nKeyError: 'x'")).toBe("other");
    expect(classifyAo3Failure("")).toBe("other");
  });
});

describe("ao3FailureOf (R9.1)", () => {
  it("a timeout counts as network", () => {
    expect(ao3FailureOf(new DownloadFailedError("timeout", "timed out"))).toBe("network");
  });
  it("exit-code is classified from stderr and message", () => {
    expect(ao3FailureOf(fff("HTTP Error in FFF 'x'(429)"))).toBe("rate-limited");
    expect(ao3FailureOf(fff("HTTP Error in FFF 'x'(403)"))).toBe("http-error");
    expect(ao3FailureOf(new DownloadFailedError("exit-code", "Network is unreachable", ""))).toBe("network");
    expect(ao3FailureOf(fff("KeyError"))).toBe("other");
  });
  it("any other error is other", () => {
    expect(ao3FailureOf(new DownloadFailedError("no-file", "none"))).toBe("other");
    expect(ao3FailureOf(new Error("Network is unreachable"))).toBe("other");
    expect(ao3FailureOf("x")).toBe("other");
  });
});

describe("isStoryGone (R8.1, R8.2)", () => {
  it.each([
    "StoryDoesNotExist",
    "Story does not exist: (https://archiveofourown.org/works/1)",
    "HTTP Error in FFF 'Not Found'(404)",
    "HTTP Error in FFF 'Gone'(410)",
    "HTTP Error 404: Not Found",
  ])("true: %s", (text) => {
    expect(isStoryGone(text)).toBe(true);
  });

  it.each([
    "Adult check required: Proceed",
    "Login Failed on non-interactive process",
    "HTTP Error in FFF 'Forbidden'(403)",
    "HTTP Error in FFF 'x'(503)",
    "",
  ])("false: %s", (text) => {
    expect(isStoryGone(text)).toBe(false);
  });
});

describe("isStoryDoesNotExist (strict gone signal, R8.1, R8.2)", () => {
  it.each(["StoryDoesNotExist", "Story does not exist: (https://archiveofourown.org/works/1)"])("true: %s", (text) => {
    expect(isStoryDoesNotExist(text)).toBe(true);
  });

  it.each([
    "HTTP Error in FFF 'Not Found'(404)",
    "HTTP Error in FFF 'Gone'(410)",
    "HTTP Error 404: Not Found",
    "ValueError: bad value (404)",
    "Login Failed on non-interactive process",
    "",
  ])("false: %s", (text) => {
    expect(isStoryDoesNotExist(text)).toBe(false);
  });
});
