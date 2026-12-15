import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStateStore, emptyState, type QueueItem, type QueueState } from "./state.js";

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bookcarrier-state-"));
  path = join(dir, "queue.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const item = (id: string): QueueItem => ({
  id,
  url: `https://archiveofourown.org/works/${id}`,
  stage: "upload",
  epubPath: `/spool/${id}/x.epub`,
  title: "Title",
  attempts: 1,
  firstQueuedAt: 1_000,
  nextAttemptAt: 2_000,
  lastError: "Host is down",
});

const stateWith = (...ids: string[]): QueueState => ({ version: 1, items: ids.map(item) });

describe("readState", () => {
  it("a missing file → empty state, no error, no corrupt backup (R2.4)", async () => {
    const result = await createStateStore(path).read();
    expect(result).toEqual({ state: emptyState() });
    expect(await readdir(dir)).toEqual([]);
  });

  it("a valid file → parsed as written", async () => {
    await writeFile(path, JSON.stringify(stateWith("1", "2")));
    expect(await createStateStore(path).read()).toEqual({ state: stateWith("1", "2") });
  });

  it("an item without the optional fields is accepted (stage download)", async () => {
    const { epubPath: _e, title: _t, ...rest } = item("1");
    const state = { version: 1, items: [{ ...rest, stage: "download" }] };
    await writeFile(path, JSON.stringify(state));
    expect((await createStateStore(path).read()).state).toEqual(state);
  });

  it("a deferred item round-trips; deferred must be a boolean when present (S7)", async () => {
    const deferred = { ...item("1"), deferred: true };
    await writeFile(path, JSON.stringify({ version: 1, items: [deferred] }));
    expect((await createStateStore(path).read()).state.items).toEqual([deferred]);
    await writeFile(path, JSON.stringify({ version: 1, items: [{ ...item("1"), deferred: "yes" }] }));
    expect((await createStateStore(path, () => 7).read()).corruptBackup).toBe(join(dir, "queue.json.corrupt-7"));
  });

  it("a waitingForKindle item round-trips; any other value is dropped and the item kept (kindle-wait-queue S1)", async () => {
    const store = createStateStore(path);
    const waiting: QueueState = { version: 1, items: [{ ...item("1"), waitingForKindle: true }] };
    await store.write(waiting);
    expect(await store.read()).toEqual({ state: waiting });
    for (const invalid of [false, "yes", 1, null]) {
      await writeFile(path, JSON.stringify({ version: 1, items: [{ ...item("1"), waitingForKindle: invalid }] }));
      const result = await store.read();
      expect(result.corruptBackup).toBeUndefined();
      expect(result.state).toEqual(stateWith("1"));
    }
  });

  const meta = {
    workId: "1",
    url: "https://archiveofourown.org/works/1",
    title: "Title",
    author: "A",
    chapters: 12,
    status: "in-progress",
  } as const;

  it("an item with meta round-trips through write and read (feature 5, R2.5)", async () => {
    const store = createStateStore(path);
    const state: QueueState = { version: 1, items: [{ ...item("1"), meta }] };
    await store.write(state);
    expect(await store.read()).toEqual({ state });
  });

  it("an item carrying both deferred and meta round-trips with both intact (#7)", async () => {
    const store = createStateStore(path);
    const state: QueueState = { version: 1, items: [{ ...item("1"), deferred: true, meta }] };
    await store.write(state);
    expect(await store.read()).toEqual({ state });
  });

  it("a pre-feature file (items without meta) loads with meta undefined and no backup (R2.6)", async () => {
    await writeFile(path, JSON.stringify(stateWith("1")));
    const result = await createStateStore(path).read();
    expect(result.corruptBackup).toBeUndefined();
    expect(result.state.items[0]?.meta).toBeUndefined();
    expect(await readdir(dir)).toEqual(["queue.json"]);
  });

  it("an item with an invalid meta loads with the meta dropped and the item kept", async () => {
    const bad = [
      { ...meta, chapters: 0 },
      { ...meta, status: "weird" },
      { ...meta, title: 3 },
      "nope",
      null,
    ];
    for (const invalid of bad) {
      await writeFile(path, JSON.stringify({ version: 1, items: [{ ...item("1"), meta: invalid }, item("2")] }));
      const result = await createStateStore(path).read();
      expect(result.corruptBackup).toBeUndefined();
      expect(result.state).toEqual(stateWith("1", "2"));
    }
    expect(await readdir(dir)).toEqual(["queue.json"]);
  });

  it("corrupt JSON → renamed to .corrupt-<ts>, empty state, and signalled (R2.5)", async () => {
    await writeFile(path, "{ not json");
    const result = await createStateStore(path, () => 1_700_000_000_000).read();
    expect(result.state).toEqual(emptyState());
    expect(result.corruptBackup).toBe(join(dir, "queue.json.corrupt-1700000000000"));
    expect(await readdir(dir)).toEqual(["queue.json.corrupt-1700000000000"]);
    expect(await readFile(join(dir, "queue.json.corrupt-1700000000000"), "utf8")).toBe("{ not json");
  });

  it("valid JSON with the wrong shape (unknown version, bad item) → treated as corrupt (R2.5)", async () => {
    for (const bad of [{ version: 2, items: [] }, { version: 1, items: [{ id: 1 }] }, []]) {
      await writeFile(path, JSON.stringify(bad));
      const result = await createStateStore(path, () => 5).read();
      expect(result.state).toEqual(emptyState());
      expect(result.corruptBackup).toBe(join(dir, "queue.json.corrupt-5"));
      await rm(join(dir, "queue.json.corrupt-5"));
    }
  });
});

describe("writeState (R2.1, R2.2)", () => {
  it("writes the full state, readable back", async () => {
    const store = createStateStore(path);
    await store.write(stateWith("1"));
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(stateWith("1"));
  });

  it("two concurrent writes → the file is valid JSON with the LAST write", async () => {
    const store = createStateStore(path);
    await Promise.all([store.write(stateWith("1")), store.write(stateWith("1", "2"))]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(stateWith("1", "2"));
  });

  it("leaves no temporary file in the directory", async () => {
    const store = createStateStore(path);
    await store.write(stateWith("1"));
    await store.write(stateWith("2"));
    expect(await readdir(dir)).toEqual(["queue.json"]);
  });

  it("creates the parent directory if it is missing", async () => {
    const nested = join(dir, "a", "b", "queue.json");
    await createStateStore(nested).write(stateWith("1"));
    expect(JSON.parse(await readFile(nested, "utf8"))).toEqual(stateWith("1"));
  });

  it("a failed write rejects, and later writes still run", async () => {
    const store = createStateStore(join(dir, "missing-file-as-dir", "queue.json"));
    await writeFile(join(dir, "missing-file-as-dir"), "a file, not a dir");
    await expect(store.write(stateWith("1"))).rejects.toThrow();
    await rm(join(dir, "missing-file-as-dir"));
    await store.write(stateWith("2"));
    expect(JSON.parse(await readFile(join(dir, "missing-file-as-dir", "queue.json"), "utf8"))).toEqual(
      stateWith("2"),
    );
  });
});

describe("update fields and remoteFile (feature 6, R5.8, R6.7, R6.8)", () => {
  const meta = {
    workId: "1",
    url: "https://archiveofourown.org/works/1",
    title: "Title",
    author: "A",
    chapters: 12,
    status: "in-progress",
  } as const;
  const update = { updateFrom: 12, updateTo: 14, replaces: "1-Title.epub" };

  it("updateFrom, updateTo and replaces survive a write and a read", async () => {
    const store = createStateStore(path);
    const state: QueueState = { version: 1, items: [{ ...item("1"), ...update }] };
    await store.write(state);
    expect(await store.read()).toEqual({ state });
  });

  it("the three fields coexist with deferred and meta (with remoteFile), all intact", async () => {
    const store = createStateStore(path);
    const state: QueueState = {
      version: 1,
      items: [{ ...item("1"), ...update, deferred: true, meta: { ...meta, remoteFile: "1-Title.epub" } }],
    };
    await store.write(state);
    expect(await store.read()).toEqual({ state });
  });

  it("a queue file written before the feature loads with the fields undefined, no corrupt backup", async () => {
    await writeFile(path, JSON.stringify(stateWith("1")));
    const result = await createStateStore(path).read();
    expect(result.corruptBackup).toBeUndefined();
    const [loaded] = result.state.items;
    expect(loaded?.updateFrom).toBeUndefined();
    expect(loaded?.updateTo).toBeUndefined();
    expect(loaded?.replaces).toBeUndefined();
    expect(await readdir(dir)).toEqual(["queue.json"]);
  });

  it.each([
    ["updateFrom", [0, -1, 1.5, "3", null, Number.MAX_SAFE_INTEGER + 2]],
    ["updateTo", [0, -1, 1.5, "3", null]],
    ["replaces", ["", "a/b.epub", 5, null]],
  ] as const)("an invalid %s is dropped and the item kept, no backup", async (field, values) => {
    for (const value of values) {
      const raw = { ...item("1"), ...update, [field]: value };
      await writeFile(path, JSON.stringify({ version: 1, items: [raw, item("2")] }));
      const result = await createStateStore(path).read();
      expect(result.corruptBackup).toBeUndefined();
      const { [field]: _dropped, ...expected } = { ...item("1"), ...update };
      expect(result.state.items).toEqual([expected, item("2")]);
    }
    expect(await readdir(dir)).toEqual(["queue.json"]);
  });

  it("a meta with an invalid remoteFile keeps the meta and drops only remoteFile", async () => {
    for (const bad of ["", "a/b", 7]) {
      await writeFile(path, JSON.stringify({ version: 1, items: [{ ...item("1"), meta: { ...meta, remoteFile: bad } }] }));
      const result = await createStateStore(path).read();
      expect(result.corruptBackup).toBeUndefined();
      expect(result.state.items[0]?.meta).toEqual(meta);
    }
  });

  describe("queued documents (kindle-wait-queue S6)", () => {
    const docItem = {
      ...item("d1"),
      url: "document:Libro.pdf",
      epubPath: "/spool/d1/Libro.pdf",
      title: "Libro.pdf",
      kind: "document" as const,
      remoteFolder: "/mnt/us/documents/pdfs/",
      fileName: "Libro.pdf",
    };

    it("round-trips through write and read", async () => {
      const store = createStateStore(path);
      await store.write({ version: 1, items: [docItem] });
      const result = await createStateStore(path).read();
      expect(result.corruptBackup).toBeUndefined();
      expect(result.state.items).toEqual([docItem]);
      expect(JSON.parse(await readFile(path, "utf8")).version).toBe(1);
    });

    it("an old file without the fields loads as a plain item", async () => {
      await writeFile(path, JSON.stringify({ version: 1, items: [item("1")] }));
      expect((await createStateStore(path).read()).state.items).toEqual([item("1")]);
    });

    it.each([
      ["kind", ["book", 5, null, ""]],
      ["remoteFolder", ["", 5, null]],
      ["fileName", ["", "a/b.pdf", 5, null]],
    ] as const)("an invalid %s is dropped and the item kept, no backup", async (field, values) => {
      for (const value of values) {
        await writeFile(path, JSON.stringify({ version: 1, items: [{ ...docItem, [field]: value }, item("2")] }));
        const result = await createStateStore(path).read();
        expect(result.corruptBackup).toBeUndefined();
        const { [field]: _dropped, ...expected } = docItem;
        expect(result.state.items).toEqual([expected, item("2")]);
      }
      expect(await readdir(dir)).toEqual(["queue.json"]);
    });
  });
});

describe("awaitingDecision and overwrite (kindle-wait-queue S5, S4)", () => {
  it("both round-trip, so a restart keeps a waiting question and an approved overwrite", async () => {
    const store = createStateStore(path);
    const doc: QueueState = {
      version: 1,
      items: [{ ...item("1"), kind: "document", awaitingDecision: true, overwrite: true }],
    };
    await store.write(doc);
    expect(await store.read()).toEqual({ state: doc });
  });

  it("any value other than true is dropped and the item kept; an old file without them loads", async () => {
    const store = createStateStore(path);
    for (const invalid of [false, "yes", 1, null]) {
      await writeFile(
        path,
        JSON.stringify({ version: 1, items: [{ ...item("1"), awaitingDecision: invalid, overwrite: invalid }] }),
      );
      const result = await store.read();
      expect(result.corruptBackup).toBeUndefined();
      expect(result.state).toEqual(stateWith("1"));
    }
  });
});
