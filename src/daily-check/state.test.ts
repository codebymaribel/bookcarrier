import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJsonFileStore } from "../shared/index.js";
import {
  emptyDailyCheckState,
  parseDailyCheckState,
  type DailyCheckState,
  type DailyCheckStore,
} from "./state.js";

let dir: string;
let path: string;
let store: DailyCheckStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bookcarrier-daily-check-"));
  path = join(dir, "daily-check.json");
  store = createJsonFileStore(path, parseDailyCheckState, emptyDailyCheckState, () => 1234);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("emptyDailyCheckState", () => {
  it("has no check, nothing remaining and no give-ups", () => {
    expect(emptyDailyCheckState()).toEqual({ version: 1, remaining: [], gaveUp: {} });
  });
});

describe("parseDailyCheckState (R4.1, R4.2)", () => {
  it("round-trips a full state", () => {
    const state: DailyCheckState = {
      version: 1,
      lastCheckAt: 1000,
      remaining: ["2", "3"],
      retryAt: 2000,
      gaveUp: { "12345": 14 },
    };
    expect(parseDailyCheckState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("round-trips an empty state", () => {
    const s = emptyDailyCheckState();
    expect(parseDailyCheckState(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });

  it("loads a file written without gaveUp as an empty record", () => {
    expect(parseDailyCheckState({ version: 1, lastCheckAt: 5, remaining: [] })).toEqual({
      version: 1,
      lastCheckAt: 5,
      remaining: [],
      gaveUp: {},
    });
  });

  it("rejects anything that is not an object, and a wrong version", () => {
    for (const raw of [null, [], "x", 1, undefined, { version: 2, remaining: [] }, { remaining: [] }]) {
      expect(parseDailyCheckState(raw)).toBeUndefined();
    }
  });

  it("rejects a bad lastCheckAt", () => {
    for (const bad of ["1", -1, 1.5, Number.NaN, null]) {
      expect(parseDailyCheckState({ version: 1, remaining: [], lastCheckAt: bad })).toBeUndefined();
    }
  });

  it("rejects a bad remaining", () => {
    for (const bad of [undefined, "1", [1], [""], ["1", 2], {}]) {
      expect(parseDailyCheckState({ version: 1, remaining: bad })).toBeUndefined();
    }
  });

  it("rejects a bad retryAt", () => {
    for (const bad of ["1", -1, 1.5, null]) {
      expect(parseDailyCheckState({ version: 1, remaining: ["1"], retryAt: bad })).toBeUndefined();
    }
  });

  it("rejects a bad gaveUp: not an object, non-digit key, zero, fraction, non-number", () => {
    for (const bad of [[], "x", null, { abc: 3 }, { "": 3 }, { "1": 0 }, { "1": 1.5 }, { "1": -2 }, { "1": "3" }]) {
      expect(parseDailyCheckState({ version: 1, remaining: [], gaveUp: bad })).toBeUndefined();
    }
  });
});

describe("the state store (R4.2, R4.3)", () => {
  it("a missing file is the empty state, with no backup", async () => {
    const r = await store.read();
    expect(r.state).toEqual(emptyDailyCheckState());
    expect(r.corruptBackup).toBeUndefined();
  });

  it("writes and reads back", async () => {
    const state: DailyCheckState = { version: 1, lastCheckAt: 9, remaining: ["1"], retryAt: 10, gaveUp: { "7": 3 } };
    await store.write(state);
    expect((await store.read()).state).toEqual(state);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(state);
  });

  it("moves a corrupt file to <path>.corrupt-<ts> and starts empty", async () => {
    await writeFile(path, "{not json");
    const r = await store.read();
    expect(r.state).toEqual(emptyDailyCheckState());
    expect(r.corruptBackup).toBe(`${path}.corrupt-1234`);
    expect(await readFile(`${path}.corrupt-1234`, "utf8")).toBe("{not json");
    expect(await readdir(dir)).toEqual(["daily-check.json.corrupt-1234"]);
  });

  it("treats a wrong version as corrupt", async () => {
    await writeFile(path, JSON.stringify({ version: 9, remaining: [] }));
    const r = await store.read();
    expect(r.corruptBackup).toBe(`${path}.corrupt-1234`);
    expect(r.state).toEqual(emptyDailyCheckState());
  });
});
