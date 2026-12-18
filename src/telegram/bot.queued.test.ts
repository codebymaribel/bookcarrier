import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import { createBot, notifyOwner, QUEUED_DOCUMENT_DATA } from "./bot.js";
import type { ResolvedConfig } from "../shared/index.js";
import type { DocumentFlow } from "../documents/index.js";
import type { Send } from "../fanfic/index.js";

const OWNER = 42;
const ID = "0b8f4c1e-6d3a-4f0e-9a52-3c7d1e2b4a96";

const config = {
  telegramToken: "123:fake",
  ownerId: OWNER,
  kindleUser: "root",
  kindleHost: "h",
  sshKeyPath: "/k",
  downloadTimeoutMs: 1,
  uploadTimeoutMs: 1,
  sshConnectTimeoutSec: 1,
  kindlePort: 22,
  documentFolders: new Map([["pdf", "/p/"]]),
} as unknown as ResolvedConfig;

const botInfo = {
  id: 1,
  is_bot: true as const,
  first_name: "B",
  username: "b_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

const tap = (fromId: number, data: string): Update => ({
  update_id: 3,
  callback_query: {
    id: "cq",
    from: { id: fromId, is_bot: false, first_name: "T" },
    chat_instance: "ci",
    data,
    message: { message_id: 7, date: 0, chat: { id: fromId, type: "private", first_name: "T" }, text: "q" },
  },
});

const flow: DocumentFlow = { onDocument: vi.fn(), onDecision: vi.fn() };

function botWith(answer: ReturnType<typeof vi.fn>) {
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const pipeline = { handle: vi.fn(), answerQueuedDocument: answer };
  const bot = createBot(config, pipeline as never, { botInfo }, flow);
  bot.api.config.use((_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return Promise.resolve({ ok: true as const, result: true as never });
  });
  return { bot, calls };
}

describe("queued document question buttons (kindle-wait-queue S5)", () => {
  it("callback data carries the queue item id and fits Telegram's 64 bytes", () => {
    expect(QUEUED_DOCUMENT_DATA.exec(`qd:${ID}:y`)?.slice(1)).toEqual([ID, "y"]);
    expect(QUEUED_DOCUMENT_DATA.exec(`qd:${ID}:n`)?.slice(1)).toEqual([ID, "n"]);
    expect(QUEUED_DOCUMENT_DATA.test(`qd:${ID}:x`)).toBe(false);
    expect(QUEUED_DOCUMENT_DATA.test("qd::y")).toBe(false);
    expect(QUEUED_DOCUMENT_DATA.test("ow:abcdEFGH:y")).toBe(false);
    expect(Buffer.byteLength(`qd:${ID}:y`)).toBeLessThanOrEqual(64);
  });

  it("notifyOwner turns the overwrite action into Replace / Keep buttons", async () => {
    const calls: Record<string, unknown>[] = [];
    const bot = createBot(config, { handle: vi.fn() }, { botInfo }, flow);
    bot.api.config.use((_prev, _method, payload) => {
      calls.push(payload as Record<string, unknown>);
      return Promise.resolve({ ok: true as const, result: true as never });
    });
    const send: Send = notifyOwner(bot, OWNER);
    await send("question?", { action: "overwrite", itemId: ID });
    expect(calls[0]).toMatchObject({
      chat_id: OWNER,
      text: "question?",
      reply_markup: {
        inline_keyboard: [[{ text: "Replace", callback_data: `qd:${ID}:y` }, { text: "Keep", callback_data: `qd:${ID}:n` }]],
      },
    });
  });

  it("Replace tap: answers the query, removes the buttons, then answers the queued document; replies go to the chat", async () => {
    const answer = vi.fn(async (_id: string, _action: string, reply: Send) => {
      await reply("done");
    });
    const { bot, calls } = botWith(answer);
    await bot.handleUpdate(tap(OWNER, `qd:${ID}:y`));
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery", "editMessageReplyMarkup", "sendMessage"]);
    expect(answer).toHaveBeenCalledWith(ID, "replace", expect.any(Function));
    expect(calls[2]?.payload).toMatchObject({ chat_id: OWNER, text: "done" });
  });

  it("Keep tap → keep; a stranger's tap does nothing", async () => {
    const answer = vi.fn(async () => {});
    const { bot } = botWith(answer);
    await bot.handleUpdate(tap(OWNER, `qd:${ID}:n`));
    expect(answer).toHaveBeenCalledWith(ID, "keep", expect.any(Function));
    answer.mockClear();
    await bot.handleUpdate(tap(99, `qd:${ID}:y`));
    expect(answer).not.toHaveBeenCalled();
  });

  it("without a pipeline that can answer, the tap is only acknowledged", async () => {
    const calls: string[] = [];
    const bot = createBot(config, { handle: vi.fn() }, { botInfo }, flow);
    bot.api.config.use((_prev, method) => {
      calls.push(method);
      return Promise.resolve({ ok: true as const, result: true as never });
    });
    await bot.handleUpdate(tap(OWNER, `qd:${ID}:y`));
    expect(calls).toEqual(["answerCallbackQuery"]);
  });
});
