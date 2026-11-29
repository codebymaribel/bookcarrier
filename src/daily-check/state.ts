import type { JsonFileStore } from "../shared/index.js";

export type DailyCheckState = {
  version: 1;
  /** Epoch ms the last check STARTED (R4.1, R4.4). */
  lastCheckAt?: number;
  /** Work ids still to check, in order (R9.1). */
  remaining: string[];
  /** Epoch ms of the next attempt over `remaining`. */
  retryAt?: number;
  /** workId → AO3 chapter count the queue gave up delivering (R6.8). */
  gaveUp: Record<string, number>;
};

export type DailyCheckStore = JsonFileStore<DailyCheckState>;

export function emptyDailyCheckState(): DailyCheckState {
  return { version: 1, remaining: [], gaveUp: {} };
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isPositiveSafeInt(v: unknown): v is number {
  return isNonNegativeSafeInt(v) && v > 0;
}

function parseGaveUp(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^\d+$/.test(key) || !isPositiveSafeInt(value)) return undefined;
    out[key] = value;
  }
  return out;
}

/**
 * Validates the parsed contents of the check's state file (R4.2). Returns `undefined` on a wrong
 * version or any malformed field, which `createJsonFileStore` treats as a corrupt file. A file
 * written without `gaveUp` loads with an empty record.
 */
export function parseDailyCheckState(raw: unknown): DailyCheckState | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r["version"] !== 1) return undefined;
  const remaining = r["remaining"];
  if (!Array.isArray(remaining) || !remaining.every((id) => typeof id === "string" && id !== "")) {
    return undefined;
  }
  const lastCheckAt = r["lastCheckAt"];
  if (lastCheckAt !== undefined && !isNonNegativeSafeInt(lastCheckAt)) return undefined;
  const retryAt = r["retryAt"];
  if (retryAt !== undefined && !isNonNegativeSafeInt(retryAt)) return undefined;
  const gaveUp = parseGaveUp(r["gaveUp"]);
  if (gaveUp === undefined) return undefined;
  const state: DailyCheckState = { version: 1, remaining: [...(remaining as string[])], gaveUp };
  if (lastCheckAt !== undefined) state.lastCheckAt = lastCheckAt;
  if (retryAt !== undefined) state.retryAt = retryAt;
  return state;
}
