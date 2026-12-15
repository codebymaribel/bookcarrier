import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommands } from "../commands/index.js";
import { type DeliveryAction, type FicMeta, type MetaResult, messages } from "../fanfic/index.js";
import { followsMessages } from "../follows/index.js";
import { UploadFailedError } from "../kindle/index.js";
import type { ResolvedConfig } from "../shared/index.js";
import { createBot } from "../telegram/index.js";
import { createDaemon, type Daemon } from "./daemon.js";

// End-to-end of feature 7 (T9): the real createDaemon (follows, queue, daily check, pipeline, state
// files over a temp directory) behind the real bot and commands. Faked: FanFicFare (download and
// meta), the Kindle uploader, the clock/timers, Telegram's transport and the owner notifier.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 0, 1, 13, 0); // 13:00 UTC: the 12:00 check is due at startup
const OWNER = 42;
const link = (id: string) => `https://archiveofourown.org/works/${id}`;

let root: string;
let cfg: ResolvedConfig;
let daemons: Daemon[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
  daemons = [];
  root = await mkdtemp(join(tmpdir(), "bookcarrier-cmd-e2e-"));
  cfg = {
    telegramToken: "1:x", ownerId: OWNER, kindleUser: "root", kindleHost: "h", sshKeyPath: "/k",
    downloadTimeoutMs: 1000, uploadTimeoutMs: 1000, sshConnectTimeoutSec: 1, kindlePort: 2222, remotePath: "/mnt/us/documents/",
    queuePath: join(root, "q.json"), followsPath: join(root, "f.json"), spoolDir: join(root, "spool"),
    giveUpAfterMs: 7 * DAY, retryBackoffMinutes: [60], deferredRetryMs: 2 * 60 * MIN, deferredGiveUpAfterMs: 30 * DAY, kindleRetryMs: 30 * MIN,
    dailyCheckTime: "12:00", dailyCheckPauseMs: 0, dailyCheckStatePath: join(root, "dc.json"), configWarnings: [],
    documentFolders: new Map([["epub", "/mnt/us/documents/"]]),
  } as ResolvedConfig;
});

afterEach(async () => {
  for (const d of daemons) d.stop();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

const botInfo = { id: 1, is_bot: true as const, first_name: "B", username: "b_bot", can_join_groups: false, can_read_all_group_messages: false,
  supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false };
const text = (t: string): Update => ({ update_id: 1, message: { message_id: 1, date: 0, chat: { id: OWNER, type: "private", first_name: "T" }, from: { id: OWNER, is_bot: false, first_name: "T" }, text: t, ...(t.startsWith("/") && { entities: [{ type: "bot_command" as const, offset: 0, length: t.split(" ")[0]!.length }] }) } });
const tap = (data: string): Update => ({ update_id: 2, callback_query: { id: "c", from: { id: OWNER, is_bot: false, first_name: "T" }, chat_instance: "ci", data, message: { message_id: 7, date: 0, chat: { id: OWNER, type: "private", first_name: "T" }, text: "D" } } });

const meta = (id: string, chapters: number): MetaResult => ({
  kind: "meta",
  meta: { workId: id, url: link(id), title: `T${id}`, author: "A", chapters, status: "in-progress" } as FicMeta,
});

async function seedFollows(fics: { id: string; chapters: number; followedAt: number }[]): Promise<void> {
  const followed = fics.map((f) => ({
    workId: f.id, url: link(f.id), title: `T${f.id}`, author: "A", chapters: f.chapters,
    status: "in-progress", followedAt: f.followedAt, updatedAt: f.followedAt,
  }));
  await writeFile(cfg.followsPath, JSON.stringify({ version: 1, followed, recent: [] }));
}

type Owner = { text: string; action: DeliveryAction };

async function boot(remote: Record<string, MetaResult>, hooks: { beforeMeta?: (id: string) => Promise<void> } = {}) {
  const w = {
    remote,
    kindleUp: false,
    owner: [] as Owner[],
    metaCalls: [] as string[],
    uploads: [] as string[],
    calls: [] as { method: string; payload: any }[],
  };
  const fetchMeta = vi.fn(async (_url: string, _dir: string, opts: { workId: string }): Promise<MetaResult> => {
    w.metaCalls.push(opts.workId);
    await hooks.beforeMeta?.(opts.workId);
    return w.remote[opts.workId] ?? { kind: "unusable", reason: "no fake" };
  });
  const download = vi.fn(async (_url: string, dir: string, opts: { workId?: string }) => {
    const id = opts.workId!;
    const file = `T${id}.epub`;
    await writeFile(join(dir, file), "epub");
    const r = w.remote[id];
    return { filePath: join(dir, file), title: `T${id}`, meta: r?.kind === "meta" ? { ...r.meta, remoteFile: file } : undefined };
  });
  const upload = vi.fn(async (path: string) => {
    if (!w.kindleUp) throw new UploadFailedError("exit-code", "Host is down", "Host is down");
    w.uploads.push(path.split("/").at(-1)!);
  });
  const daemon = await createDaemon(cfg, {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    notify: async (t, action) => { w.owner.push({ text: t, action }); },
    download: download as never,
    upload: upload as never,
    fetchMeta: fetchMeta as never,
    removeFromKindle: vi.fn(async () => {}) as never,
  });
  daemons.push(daemon);
  const commands = createCommands({
    follows: daemon.follows, queue: daemon.queue, dailyCheck: daemon.dailyCheck!, timeZone: "UTC",
  });
  const bot = createBot(cfg, daemon.pipeline, { botInfo }, undefined, daemon.follows, commands);
  bot.api.config.use((_p, method, payload) => { w.calls.push({ method, payload }); return Promise.resolve({ ok: true as const, result: true as never }); });
  return { w, daemon, bot };
}

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const followedIds = async () => (await readJson(cfg.followsPath)).followed.map((f: { workId: string }) => f.workId);
const sent = (calls: { method: string; payload: any }[]) => calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text as string);
const idle = (d: Daemon) => vi.waitFor(() => expect(d.dailyCheck!.nextWakeAt()).toBeDefined());

describe("e2e /list /drop /status (feature 7)", () => {
  it("R4.8, criterion 8: dropping a fic with an update in the queue leaves the queue item untouched, and the queue still delivers it", async () => {
    await seedFollows([{ id: "1", chapters: 12, followedAt: 1 }]);
    const { w, daemon, bot } = await boot({ "1": meta("1", 14) });
    daemon.start();
    await vi.waitFor(() => expect(daemon.queue.items()).toHaveLength(1));
    await idle(daemon);
    const queuedBefore = await readFile(cfg.queuePath, "utf8");
    const itemBefore = structuredClone(daemon.queue.items()[0]!);
    expect(itemBefore).toMatchObject({ stage: "upload", updateFrom: 12, updateTo: 14 });

    await bot.handleUpdate(tap("dr:1"));
    expect(sent(w.calls).at(-1)).toBe(followsMessages.unfollowed("T1"));
    expect(await followedIds()).toEqual([]);
    expect(daemon.queue.items()).toEqual([itemBefore]);
    expect(await readFile(cfg.queuePath, "utf8")).toBe(queuedBefore);

    // the Kindle comes back: the queue item is delivered anyway
    const ownerBefore = w.owner.length;
    w.kindleUp = true;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    await vi.waitFor(() => expect(daemon.queue.items()).toEqual([]));
    expect(w.uploads).toEqual(["T1.epub"]);
    await vi.waitFor(() => expect(w.owner).toHaveLength(ownerBefore + 1));
    // no longer followed: a plain delivery with a Follow button (recovery path), no new-chapters message
    expect(w.owner.at(-1)).toEqual({ text: messages.delivered("T1"), action: { action: "follow", workId: "1" } });
    expect(await followedIds()).toEqual([]); // delivering does not re-follow
  });

  it("R4.9, feature 6 R9.7: a fic dropped while the daily check is running is not checked by that run", async () => {
    await seedFollows([1, 2, 3].map((n) => ({ id: String(n), chapters: 5, followedAt: n })));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { w, daemon, bot } = await boot(
      { "1": meta("1", 5), "2": meta("2", 5), "3": meta("3", 5) },
      { beforeMeta: async (id) => { if (id === "1") await gate; } },
    );
    daemon.start();
    await vi.waitFor(() => expect(w.metaCalls).toEqual(["1"])); // the run is in progress, waiting on fic 1
    expect(daemon.dailyCheck!.snapshot()).toMatchObject({ running: true });

    await bot.handleUpdate(tap("dr:2"));
    expect(sent(w.calls).at(-1)).toBe(followsMessages.unfollowed("T2"));
    release();
    await idle(daemon);
    expect(w.metaCalls).toEqual(["1", "3"]);
    expect(await followedIds()).toEqual(["1", "3"]);
    expect((await readJson(cfg.dailyCheckStatePath)).remaining).toEqual([]);
  });

  it("R3, R5, R4.1; criteria 2, 9, 10, 15: /list, /status and /drop read the real follows, queue and daily check", async () => {
    await seedFollows([
      { id: "2", chapters: 7, followedAt: 20 },
      { id: "1", chapters: 12, followedAt: 10 },
    ]);
    const { w, daemon, bot } = await boot({ "1": meta("1", 14), "2": meta("2", 7) });

    // before the daemon starts: no check has run, the 12:00 one is due today
    await bot.handleUpdate(text("/status"));
    expect(sent(w.calls).at(-1)).toBe(
      ["Following: 2 fics", "Retry queue: 0 to download · 0 to send", "Last daily check: none yet", "Next daily check: today 12:00"].join("\n"),
    );

    daemon.start();
    await vi.waitFor(() => expect(daemon.queue.items()).toHaveLength(1));
    await idle(daemon);
    const nextTry = new Date(daemon.queue.items()[0]!.nextAttemptAt);
    expect(nextTry.getTime()).toBeGreaterThan(T0);

    w.calls.length = 0;
    await bot.handleUpdate(text("/list"));
    const list = sent(w.calls);
    expect(list).toHaveLength(1);
    const lines = list[0]!.split("\n");
    expect(lines).toContain("Following (2)");
    expect(lines.indexOf("• T1 — A, 12 chapters")).toBeGreaterThan(lines.indexOf("Following (2)"));
    expect(lines.indexOf("• T2 — A, 7 chapters")).toBeGreaterThan(lines.indexOf("• T1 — A, 12 chapters")); // oldest first
    expect(lines).toContain("Retry queue (1)");
    expect(lines.find((l) => l.startsWith("• T1 — waiting to send to the Kindle"))).toMatch(/next try (today|tomorrow) \d\d:\d\d$/);

    w.calls.length = 0;
    await bot.handleUpdate(text("/status"));
    const status = sent(w.calls).at(-1)!.split("\n");
    expect(status).toContain("Following: 2 fics");
    expect(status).toContain("Retry queue: 0 to download · 1 to send");
    expect(status).toContain("Last daily check: today 13:00");
    expect(status).toContain("Next daily check: tomorrow 12:00");

    w.calls.length = 0;
    await bot.handleUpdate(text("/drop"));
    const page = w.calls.find((c) => c.method === "sendMessage")!.payload;
    expect(page.text).toBe("Tap a fic to stop following it:");
    expect(page.reply_markup.inline_keyboard).toEqual([[{ text: "T1", callback_data: "dr:1" }], [{ text: "T2", callback_data: "dr:2" }]]);
  });
});
