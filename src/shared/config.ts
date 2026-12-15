import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** Shape of the config file as written by the owner (design.md). */
export type Config = {
  // required
  telegramToken: string;
  ownerId: number;
  kindleUser: string;
  kindleHost: string;
  sshKeyPath: string;

  // optional, with defaults in code
  downloadTimeoutMs?: number;
  uploadTimeoutMs?: number;
  sshConnectTimeoutSec?: number;
  kindlePort?: number;
  remotePath?: string;

  // retry queue (feature 2)
  /** Queue state file. `~` is expanded. */
  queuePath?: string;
  /** Follow state file (feature 5, R7.1). `~` is expanded. */
  followsPath?: string;
  /** Daily update check (feature 6, R2.1): "HH:MM" in UTC. Invalid → warning, check disabled (R2.2). */
  dailyCheckTime?: string;
  /** Pause between two fics checked in one run, in ms; 0 allowed (R2.3). */
  dailyCheckPauseMs?: number;
  /** Daily check state file (R2.4). `~` is expanded. */
  dailyCheckStatePath?: string;
  /** Directory where downloaded EPUBs wait for delivery; never the system temp dir. */
  spoolDir?: string;
  /** Give up on a queued request this long after it was first enqueued. */
  giveUpAfterMs?: number;
  /** Backoff ladder, one delay per retry, in minutes. */
  retryBackoffMinutes?: number[];
  /** Rate-limit deferral: wait between retries once AO3's 429 outlasted the window above. */
  deferredRetryMs?: number;
  /** Rate-limit deferral: abandon a deferred request this long after it was first enqueued. */
  deferredGiveUpAfterMs?: number;
  /** Kindle wait: once the ladder ran out on a book in hand, retry this often, with no limit. */
  kindleRetryMs?: number;

  // document send (feature 3)
  /**
   * Extension (lower-case, no dot) → folder on the Kindle. Its keys are the accepted formats.
   * When present it replaces the default as a whole (R8.3).
   */
  documentFolders?: Record<string, string>;
};

/** Config with optional fields already resolved: what the rest of the daemon uses. */
export type ResolvedConfig = Omit<Required<Config>, "documentFolders" | "dailyCheckTime"> & {
  /** Valid "HH:MM" (UTC), or `undefined` when the configured value was invalid (R2.2). */
  dailyCheckTime: string | undefined;
  /** Non-fatal config problems; the daemon logs each at WARN. `parseConfig` stays pure. */
  configWarnings: readonly string[];
  /**
   * Extension → folder, always ending in "/". A Map, not a plain object, so a lookup like
   * `x.constructor` never hits `Object.prototype` (design.md).
   */
  documentFolders: ReadonlyMap<string, string>;
};

const DEFAULT_DOCUMENTS_FOLDER = "/mnt/us/documents/books/";

export const CONFIG_DEFAULTS = {
  downloadTimeoutMs: 600_000,
  uploadTimeoutMs: 120_000,
  sshConnectTimeoutSec: 10,
  kindlePort: 2222,
  remotePath: "/mnt/us/documents/books/",
  queuePath: join(homedir(), ".bookcarrier", "queue.json"),
  followsPath: join(homedir(), ".bookcarrier", "follows.json"),
  spoolDir: join(homedir(), ".bookcarrier", "spool"),
  giveUpAfterMs: 1_800_000,
  retryBackoffMinutes: [1, 2, 4, 8, 15],
  deferredRetryMs: 7_200_000,
  deferredGiveUpAfterMs: 86_400_000,
  kindleRetryMs: 1_800_000,
  dailyCheckTime: "12:00",
  dailyCheckPauseMs: 60_000,
  dailyCheckStatePath: join(homedir(), ".bookcarrier", "daily-check.json"),
  /** A config with nothing to warn about. */
  configWarnings: [] as readonly string[],
  /** The default formats and their folder (R8.1, R8.2). Never mutated: parseConfig copies it. */
  documentFolders: new Map([
    ["epub", DEFAULT_DOCUMENTS_FOLDER],
    ["mobi", DEFAULT_DOCUMENTS_FOLDER],
    ["pdf", DEFAULT_DOCUMENTS_FOLDER],
  ]) as ReadonlyMap<string, string>,
} as const satisfies Required<Pick<Config, Exclude<OptionalKey, "retryBackoffMinutes">>> &
  Pick<Config, "retryBackoffMinutes"> &
  Pick<ResolvedConfig, "documentFolders" | "configWarnings">;

type OptionalKey =
  | "downloadTimeoutMs"
  | "uploadTimeoutMs"
  | "sshConnectTimeoutSec"
  | "kindlePort"
  | "remotePath"
  | "queuePath"
  | "followsPath"
  | "spoolDir"
  | "giveUpAfterMs"
  | "retryBackoffMinutes"
  | "deferredRetryMs"
  | "deferredGiveUpAfterMs"
  | "kindleRetryMs"
  | "dailyCheckTime"
  | "dailyCheckPauseMs"
  | "dailyCheckStatePath";

/** Fixed path of the real config, outside the repo (R6.1). */
export const DEFAULT_CONFIG_PATH = join(homedir(), ".bookcarrier", "config.json");

/** Filename of the repo's example file (R6.2); never accepted as the real config. */
export const EXAMPLE_CONFIG_FILENAME = "config.example.json";

/** Config error carrying the list of problems found, to log which field is wrong (R6.4). */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid config:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

/**
 * Expands a leading `~` (alone or as `~/…`) to the user's home directory.
 * Neither `fs` nor `spawn` do it, so an unexpanded `~/.ssh/key` would be reported as a missing key.
 * `~other/x` (another user's home) is left untouched.
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a required non-empty string; adds the problem to the list if it is not valid. */
function requireString(raw: Record<string, unknown>, key: string, problems: string[]): string {
  const value = raw[key];
  if (value === undefined) problems.push(`missing required field "${key}"`);
  else if (typeof value !== "string" || value.trim() === "")
    problems.push(`"${key}" must be a non-empty string`);
  return typeof value === "string" ? value : "";
}

/** Validates an optional non-empty string; returns the default if it is missing. */
function optionalString(
  raw: Record<string, unknown>,
  key: OptionalKey,
  fallback: string,
  problems: string[],
): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(`"${key}" is optional, but if present it must be a non-empty string`);
    return fallback;
  }
  return value;
}

/** Validates the optional backoff ladder: a non-empty list of positive integers (minutes). */
function optionalLadder(raw: Record<string, unknown>, problems: string[]): number[] {
  const value = raw["retryBackoffMinutes"];
  if (value === undefined) return [...CONFIG_DEFAULTS.retryBackoffMinutes];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((v) => typeof v === "number" && Number.isInteger(v) && v > 0)
  ) {
    problems.push(
      `"retryBackoffMinutes" is optional, but if present it must be a non-empty list of positive integers`,
    );
    return [...CONFIG_DEFAULTS.retryBackoffMinutes];
  }
  return value as number[];
}

/** A format key: a lower-case extension without a dot (R8.4). */
const EXTENSION_KEY = /^[a-z0-9]+$/;

/**
 * Validates the optional `documentFolders` map and resolves it to a fresh Map (R8.1–R8.5).
 * Absent → the default; present → replaces it as a whole. Every bad entry is named.
 */
function parseDocumentFolders(raw: unknown, problems: string[]): ReadonlyMap<string, string> {
  if (raw === undefined) return new Map(CONFIG_DEFAULTS.documentFolders);
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) {
    problems.push(
      `"documentFolders" is optional, but if present it must be a non-empty object mapping extensions to Kindle folders`,
    );
    return new Map(CONFIG_DEFAULTS.documentFolders);
  }
  const folders = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    if (!EXTENSION_KEY.test(key)) {
      problems.push(
        `documentFolders: key "${key}" must be a lower-case extension without a dot (only a-z and 0-9)`,
      );
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`documentFolders: the folder for "${key}" must be a non-empty string`);
      continue;
    }
    if (!value.startsWith("/")) {
      problems.push(
        `documentFolders: the folder for "${key}" must be an absolute path (starting with "/"), got "${value}"`,
      );
      continue;
    }
    folders.set(key, value.endsWith("/") ? value : `${value}/`);
  }
  return folders;
}

/** Validates an optional positive integer; returns the default if it is missing. */
function optionalPositiveInt(
  raw: Record<string, unknown>,
  key: OptionalKey,
  fallback: number,
  problems: string[],
): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    problems.push(`"${key}" is optional, but if present it must be a positive integer`);
    return fallback;
  }
  return value;
}

/** Validates an optional non-negative integer (0 allowed); returns the default if it is missing. */
function optionalNonNegativeInt(
  raw: Record<string, unknown>,
  key: OptionalKey,
  fallback: number,
  problems: string[],
): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    problems.push(`"${key}" is optional, but if present it must be a non-negative integer`);
    return fallback;
  }
  return value;
}

/** "HH:MM", 00:00 to 23:59 (R2.1). */
const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Resolves `dailyCheckTime`. An invalid value is NOT a ConfigError: it resolves to `undefined`
 * and adds a warning, so the daemon starts with the check disabled (R2.2).
 */
function parseDailyCheckTime(raw: unknown, warnings: string[]): string | undefined {
  if (raw === undefined) return CONFIG_DEFAULTS.dailyCheckTime;
  if (typeof raw === "string" && TIME_OF_DAY.test(raw)) return raw;
  warnings.push(
    `"dailyCheckTime" is invalid (got ${JSON.stringify(raw)}; expected "HH:MM" in UTC, 00:00 to 23:59): ` +
      `the daily check is disabled until the config is fixed and the daemon restarted`,
  );
  return undefined;
}

/**
 * Validates an already-parsed object and applies defaults for optional fields.
 * Collects all problems before throwing, so a single failed startup
 * shows everything that needs fixing.
 */
export function parseConfig(raw: unknown): ResolvedConfig {
  if (!isPlainObject(raw)) throw new ConfigError(["the config must be a JSON object"]);
  const problems: string[] = [];

  const telegramToken = requireString(raw, "telegramToken", problems);
  const kindleUser = requireString(raw, "kindleUser", problems);
  const kindleHost = requireString(raw, "kindleHost", problems);
  const sshKeyPath = requireString(raw, "sshKeyPath", problems);

  const ownerIdRaw = raw["ownerId"];
  if (ownerIdRaw === undefined) problems.push(`missing required field "ownerId"`);
  else if (typeof ownerIdRaw !== "number" || !Number.isSafeInteger(ownerIdRaw) || ownerIdRaw <= 0)
    problems.push(`"ownerId" must be a positive integer (the Telegram ID)`);
  const ownerId = typeof ownerIdRaw === "number" ? ownerIdRaw : 0;

  if (kindleHost.includes("@"))
    problems.push(`"kindleHost" must not include a user (IP or hostname only); the user goes in "kindleUser"`);

  const downloadTimeoutMs = optionalPositiveInt(
    raw,
    "downloadTimeoutMs",
    CONFIG_DEFAULTS.downloadTimeoutMs,
    problems,
  );
  const uploadTimeoutMs = optionalPositiveInt(
    raw,
    "uploadTimeoutMs",
    CONFIG_DEFAULTS.uploadTimeoutMs,
    problems,
  );
  const sshConnectTimeoutSec = optionalPositiveInt(
    raw,
    "sshConnectTimeoutSec",
    CONFIG_DEFAULTS.sshConnectTimeoutSec,
    problems,
  );
  const kindlePort = optionalPositiveInt(raw, "kindlePort", CONFIG_DEFAULTS.kindlePort, problems);

  let remotePath: string = CONFIG_DEFAULTS.remotePath;
  const remotePathRaw = raw["remotePath"];
  if (remotePathRaw !== undefined) {
    if (typeof remotePathRaw !== "string" || remotePathRaw.trim() === "")
      problems.push(`"remotePath" is optional, but if present it must be a non-empty string`);
    else remotePath = remotePathRaw;
  }

  const queuePath = optionalString(raw, "queuePath", CONFIG_DEFAULTS.queuePath, problems);
  const followsPath = optionalString(raw, "followsPath", CONFIG_DEFAULTS.followsPath, problems);
  const spoolDir = optionalString(raw, "spoolDir", CONFIG_DEFAULTS.spoolDir, problems);
  const giveUpAfterMs = optionalPositiveInt(
    raw,
    "giveUpAfterMs",
    CONFIG_DEFAULTS.giveUpAfterMs,
    problems,
  );
  const retryBackoffMinutes = optionalLadder(raw, problems);
  const deferredRetryMs = optionalPositiveInt(
    raw,
    "deferredRetryMs",
    CONFIG_DEFAULTS.deferredRetryMs,
    problems,
  );
  const deferredGiveUpAfterMs = optionalPositiveInt(
    raw,
    "deferredGiveUpAfterMs",
    CONFIG_DEFAULTS.deferredGiveUpAfterMs,
    problems,
  );
  const kindleRetryMs = optionalPositiveInt(
    raw,
    "kindleRetryMs",
    CONFIG_DEFAULTS.kindleRetryMs,
    problems,
  );
  const dailyCheckPauseMs = optionalNonNegativeInt(
    raw,
    "dailyCheckPauseMs",
    CONFIG_DEFAULTS.dailyCheckPauseMs,
    problems,
  );
  const dailyCheckStatePath = optionalString(
    raw,
    "dailyCheckStatePath",
    CONFIG_DEFAULTS.dailyCheckStatePath,
    problems,
  );
  const configWarnings: string[] = [];
  const dailyCheckTime = parseDailyCheckTime(raw["dailyCheckTime"], configWarnings);
  const documentFolders = parseDocumentFolders(raw["documentFolders"], problems);

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    telegramToken,
    ownerId,
    kindleUser,
    kindleHost,
    sshKeyPath: expandHome(sshKeyPath),
    downloadTimeoutMs,
    uploadTimeoutMs,
    sshConnectTimeoutSec,
    kindlePort,
    remotePath,
    queuePath: expandHome(queuePath),
    followsPath: expandHome(followsPath),
    spoolDir: expandHome(spoolDir),
    giveUpAfterMs,
    retryBackoffMinutes,
    deferredRetryMs,
    deferredGiveUpAfterMs,
    kindleRetryMs,
    dailyCheckTime,
    dailyCheckPauseMs,
    dailyCheckStatePath: expandHome(dailyCheckStatePath),
    configWarnings,
    documentFolders,
  };
}

/**
 * Reads and validates the config from disk (async, does not block the loop).
 * Explicitly rejects `config.example.json`: that file is only a
 * repo template and is never used as the real config (R6.2).
 */
export async function loadConfig(path: string = DEFAULT_CONFIG_PATH): Promise<ResolvedConfig> {
  if (basename(path) === EXAMPLE_CONFIG_FILENAME) {
    throw new ConfigError([
      `"${path}" is the repo's example file; copy it to ${DEFAULT_CONFIG_PATH} and fill it in`,
    ]);
  }

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = isPlainObject(err) && typeof err["code"] === "string" ? err["code"] : "unknown";
    throw new ConfigError([`could not read "${path}" (${code})`]);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError([`"${path}" is not valid JSON`]);
  }
  return parseConfig(raw);
}
