import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import { createBot, DROP_DATA, registerCommandMenu, unfollowKeyboard } from "./bot.js";
import type { Pipeline } from "../fanfic/index.js";
import { type Follows, followsMessages } from "../follows/index.js";
import { type Commands, commandsMessages } from "../commands/index.js";
import type { DocumentFlow } from "../documents/index.js";
import { logger as defaultLogger, type ResolvedConfig } from "../shared/index.js";

const MIN = 60_000;
const OWNER = 42;
const STRANGER = 99;
const botConfig: ResolvedConfig = {
  telegramToken: "123:fake",
  ownerId: OWNER,
  kindleUser: "root",
  kindleHost: "192.168.1.50",
  sshKeyPath: "/keys/kindle",
  downloadTimeoutMs: 1_000,
  uploadTimeoutMs: 1_000,
  sshConnectTimeoutSec: 1,
  kindlePort: 2222,
  remotePath: "/mnt/us/documents/books/AO3/",
  queuePath: "/q/queue.json",
  followsPath: "/q/follows.json",
  spoolDir: "/q/spool",
  giveUpAfterMs: 30 * MIN,
  retryBackoffMinutes: [1, 2, 4, 8, 15],
  deferredRetryMs: 7_200_000,
  deferredGiveUpAfterMs: 86_400_000, kindleRetryMs: 1_800_000,
  dailyCheckTime: "12:00",
  dailyCheckPauseMs: 0,
  dailyCheckStatePath: "/q/daily-check.json",
  configWarnings: [],
  documentFolders: new Map([["epub", "/mnt/us/documents/books/"]]),
};
const botInfo = {
  id: 1,
  is_bot: true as const,
  first_name: "Bookcarrier",
  username: "bookcarrier_bot",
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
const LINK = "https://archiveofourown.org/works/65164981";

const user = (id: number) => ({ id, is_bot: false, first_name: "T" });
const chat = (id: number) => ({ id, type: "private" as const, first_name: "T" });

/** A text message; a leading `/word` (up to the first space) carries the bot_command entity Telegram adds. */
const text = (fromId: number, body: string): Update => {
  const isCommand = body.startsWith("/");
  const length = body.search(/\s/) === -1 ? body.length : body.search(/\s/);
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: chat(fromId),
      from: user(fromId),
      text: body,
      ...(isCommand ? { entities: [{ type: "bot_command" as const, offset: 0, length }] } : {}),
    },
  };
};

const captionedDocument = (caption: string): Update => ({
  update_id: 2,
  message: {
    message_id: 2,
    date: 0,
    chat: chat(OWNER),
    from: user(OWNER),
    caption,
    caption_entities: [{ type: "bot_command", offset: 0, length: caption.length }],
    document: { file_id: "F", file_unique_id: "U", file_name: "Libro.epub", file_size: 10 },
  },
});

const rows = (...ids: string[]) => ({
  inline_keyboard: ids.map((id) => [{ text: `Fic ${id}`, callback_data: `dr:${id}` }]),
});

const tap = (fromId: number, data: string, markup: ReturnType<typeof rows> = rows("1", "2", "3")): Update => ({
  update_id: 3,
  callback_query: {
    id: "cq-1",
    from: user(fromId),
    chat_instance: "ci",
    data,
    message: { message_id: 7, date: 0, chat: chat(fromId), text: "Tap a fic", reply_markup: markup },
  },
});

type Call = { method: string; payload: Record<string, unknown> };

function fakeCommands(overrides: Partial<Commands> = {}): Commands {
  return {
    list: vi.fn(() => ["list one", "list two"]),
    drop: vi.fn(() => [{ text: "Tap a fic to stop following it:", buttons: [{ label: "A", workId: "11" }] }]),
    status: vi.fn(() => "status text"),
    ...overrides,
  };
}

function fakeFollows(overrides: Partial<Follows> = {}) {
  return {
    follow: vi.fn(),
    unfollow: vi.fn(
      async () => ({ kind: "unfollowed", title: "Title" }) as Awaited<ReturnType<Follows["unfollow"]>>,
    ),
    ...overrides,
  };
}

function botWith(
  opts: {
    commands?: Commands;
    follows?: ReturnType<typeof fakeFollows>;
    failMethods?: string[];
    documents?: DocumentFlow;
  } = {},
) {
  const calls: Call[] = [];
  const documents: DocumentFlow = opts.documents ?? { onDocument: vi.fn(), onDecision: vi.fn() };
  const pipeline = { handle: vi.fn(async () => {}) } satisfies Pick<Pipeline, "handle">;
  const commands = opts.commands ?? fakeCommands();
  const follows = opts.follows ?? fakeFollows();
  const bot = createBot(botConfig, pipeline, { botInfo }, documents, follows, commands);
  bot.api.config.use((_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (opts.failMethods?.includes(method)) return Promise.reject(new Error(`${method} failed`));
    return Promise.resolve({ ok: true as const, result: true as never });
  });
  const methods = () => calls.map((c) => c.method);
  const texts = () => calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload["text"]));
  const edit = () => calls.find((c) => c.method === "editMessageReplyMarkup");
  return { bot, calls, methods, texts, edit, documents, pipeline, commands, follows };
}

describe("grammY behavior pinned (R2.1, R2.2; criterion 11)", () => {
  it("/list@<this bot's username> runs the command", async () => {
    const { bot, commands, pipeline } = botWith();
    await bot.handleUpdate(text(OWNER, "/list@bookcarrier_bot"));
    expect(commands.list).toHaveBeenCalledOnce();
    expect(pipeline.handle).not.toHaveBeenCalled();
  });

  it("/list@otherbot does not run the command (it falls through to the pipeline)", async () => {
    const { bot, commands, pipeline } = botWith();
    await bot.handleUpdate(text(OWNER, "/list@otherbot"));
    expect(commands.list).not.toHaveBeenCalled();
    expect(pipeline.handle).toHaveBeenCalledOnce();
  });

  it("/status extra words runs /status", async () => {
    const { bot, commands, texts, pipeline } = botWith();
    await bot.handleUpdate(text(OWNER, "/status extra words"));
    expect(commands.status).toHaveBeenCalledOnce();
    expect(texts()).toEqual(["status text"]);
    expect(pipeline.handle).not.toHaveBeenCalled();
  });

  it("a document captioned /list reaches the document flow, not the command", async () => {
    const { bot, commands, documents, calls } = botWith();
    await bot.handleUpdate(captionedDocument("/list"));
    expect(documents.onDocument).toHaveBeenCalledOnce();
    expect(commands.list).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("/foo, an AO3 link and plain text still reach pipeline.handle", async () => {
    const { bot, pipeline, commands } = botWith();
    await bot.handleUpdate(text(OWNER, "/foo"));
    await bot.handleUpdate(text(OWNER, LINK));
    await bot.handleUpdate(text(OWNER, "hello there"));
    expect(pipeline.handle).toHaveBeenCalledTimes(3);
    expect(pipeline.handle).toHaveBeenNthCalledWith(1, "/foo", expect.any(Function));
    expect(pipeline.handle).toHaveBeenNthCalledWith(2, LINK, expect.any(Function));
    expect(pipeline.handle).toHaveBeenNthCalledWith(3, "hello there", expect.any(Function));
    expect(commands.list).not.toHaveBeenCalled();
    expect(commands.drop).not.toHaveBeenCalled();
    expect(commands.status).not.toHaveBeenCalled();
  });
});

describe("command handlers (R3, R4.1–R4.3, R5)", () => {
  it("/list sends each string as its own message, in order", async () => {
    const { bot, texts, methods } = botWith();
    await bot.handleUpdate(text(OWNER, "/list"));
    expect(texts()).toEqual(["list one", "list two"]);
    expect(methods()).toEqual(["sendMessage", "sendMessage"]);
  });

  it("/status sends one message", async () => {
    const { bot, texts } = botWith();
    await bot.handleUpdate(text(OWNER, "/status"));
    expect(texts()).toEqual(["status text"]);
  });

  it("/drop sends each page with one dr:<id> button per row; a page without buttons has no keyboard", async () => {
    const commands = fakeCommands({
      drop: vi.fn(() => [
        {
          text: "Tap a fic to stop following it:",
          buttons: [
            { label: "A", workId: "11" },
            { label: "B", workId: "22" },
          ],
        },
        { text: "More:", buttons: [{ label: "C", workId: "33" }] },
        { text: "You're not following any fic.", buttons: [] },
      ]),
    });
    const { bot, calls } = botWith({ commands });
    await bot.handleUpdate(text(OWNER, "/drop"));
    const sent = calls.filter((c) => c.method === "sendMessage");
    expect(sent.map((c) => c.payload["text"])).toEqual([
      "Tap a fic to stop following it:",
      "More:",
      "You're not following any fic.",
    ]);
    expect(sent[0]?.payload["reply_markup"]).toEqual({
      inline_keyboard: [[{ text: "A", callback_data: "dr:11" }], [{ text: "B", callback_data: "dr:22" }]],
    });
    expect(sent[1]?.payload["reply_markup"]).toEqual({ inline_keyboard: [[{ text: "C", callback_data: "dr:33" }]] });
    expect(sent[2]?.payload["reply_markup"]).toBeUndefined();
  });

  it("a stranger's /list, /drop and /status get no reply and run nothing", async () => {
    const { bot, calls, commands } = botWith();
    for (const body of ["/list", "/drop", "/status"]) await bot.handleUpdate(text(STRANGER, body));
    expect(calls).toEqual([]);
    expect(commands.list).not.toHaveBeenCalled();
    expect(commands.drop).not.toHaveBeenCalled();
    expect(commands.status).not.toHaveBeenCalled();
  });

  it("a failing reply is logged with warn and not retried (R6.1)", async () => {
    const warn = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    const { bot, calls } = botWith({ failMethods: ["sendMessage"] });
    await expect(bot.handleUpdate(text(OWNER, "/status"))).resolves.toBeUndefined();
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("a failing /list reply does not stop the remaining messages from being attempted once each", async () => {
    const warn = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    const { bot, calls } = botWith({ failMethods: ["sendMessage"] });
    await bot.handleUpdate(text(OWNER, "/list"));
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("without commands, /list goes to the pipeline as before", async () => {
    const pipeline = { handle: vi.fn(async () => {}) };
    const bot = createBot(botConfig, pipeline, { botInfo });
    bot.api.config.use(() => Promise.resolve({ ok: true as const, result: true as never }));
    await bot.handleUpdate(text(OWNER, "/list"));
    expect(pipeline.handle).toHaveBeenCalledWith("/list", expect.any(Function));
  });
});

describe("dr: tap handler (R4.4–R4.7)", () => {
  it("DROP_DATA matches dr:<1–12 digits> and nothing else", () => {
    expect(DROP_DATA.exec("dr:42")?.[1]).toBe("42");
    expect(DROP_DATA.test("dr:123456789012")).toBe(true);
    expect(DROP_DATA.test("dr:1234567890123")).toBe(false);
    expect(DROP_DATA.test("dr:abc")).toBe(false);
    expect(DROP_DATA.test("uf:1")).toBe(false);
  });

  it("tapping the middle of 3 answers, unfollows, edits the keyboard to the other 2 rows and replies", async () => {
    const follows = fakeFollows();
    const { bot, methods, texts, edit } = botWith({ follows });
    await bot.handleUpdate(tap(OWNER, "dr:2"));
    expect(follows.unfollow).toHaveBeenCalledExactlyOnceWith("2");
    expect(methods()).toEqual(["answerCallbackQuery", "editMessageReplyMarkup", "sendMessage"]);
    expect(edit()?.payload).toMatchObject({ chat_id: OWNER, message_id: 7 });
    expect(edit()?.payload["reply_markup"]).toEqual(rows("1", "3"));
    expect(texts()).toEqual([followsMessages.unfollowed("Title")]);
    expect(texts()[0]).toBe("OK, I'm no longer following “Title”.");
  });

  it("tapping the last remaining button leaves the message with no keyboard", async () => {
    const { bot, edit } = botWith();
    await bot.handleUpdate(tap(OWNER, "dr:1", rows("1")));
    expect(edit()).toBeDefined();
    expect(edit()?.payload["reply_markup"]).toBeUndefined();
  });

  it("not followed → notFollowing reply, no edit", async () => {
    const follows = fakeFollows({ unfollow: vi.fn(async () => ({ kind: "not-followed" }) as never) });
    const { bot, methods, texts } = botWith({ follows });
    await bot.handleUpdate(tap(OWNER, "dr:2"));
    expect(methods()).toEqual(["answerCallbackQuery", "sendMessage"]);
    expect(texts()).toEqual([followsMessages.notFollowing()]);
    expect(texts()[0]).toBe("I wasn't following that fic, so nothing changed.");
  });

  it("unfollow throwing → error logged, followSaveFailed reply, no edit", async () => {
    const boom = new Error("disk full");
    const error = vi.spyOn(defaultLogger, "error").mockImplementation(() => {});
    const follows = fakeFollows({ unfollow: vi.fn().mockRejectedValue(boom) });
    const { bot, methods, texts } = botWith({ follows });
    await bot.handleUpdate(tap(OWNER, "dr:2"));
    expect(methods()).toEqual(["answerCallbackQuery", "sendMessage"]);
    expect(texts()).toEqual([followsMessages.followSaveFailed()]);
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: boom }));
    error.mockRestore();
  });

  it("answer and edit failures only warn; the reply is still sent and nothing is retried", async () => {
    const warn = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    const { bot, calls, texts } = botWith({ failMethods: ["answerCallbackQuery", "editMessageReplyMarkup"] });
    await bot.handleUpdate(tap(OWNER, "dr:2"));
    expect(texts()).toEqual([followsMessages.unfollowed("Title")]);
    expect(calls.filter((c) => c.method === "editMessageReplyMarkup")).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("a stranger's tap is ignored", async () => {
    const follows = fakeFollows();
    const { bot, calls } = botWith({ follows });
    await bot.handleUpdate(tap(STRANGER, "dr:2"));
    expect(follows.unfollow).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("a uf: tap still removes the whole keyboard as before", async () => {
    const follows = fakeFollows();
    const { bot, methods, edit, texts } = botWith({ follows });
    await bot.handleUpdate(tap(OWNER, "uf:2"));
    expect(methods()).toEqual(["answerCallbackQuery", "editMessageReplyMarkup", "sendMessage"]);
    expect(edit()?.payload["reply_markup"]).toBeUndefined();
    expect(texts()).toEqual([followsMessages.unfollowed("Title")]);
  });
});

describe("registerCommandMenu (R2.5; criterion 13)", () => {
  it("calls setMyCommands with the three commands and the owner's chat scope", async () => {
    const setMyCommands = vi.fn(async () => true as const);
    await registerCommandMenu({ setMyCommands }, OWNER);
    expect(setMyCommands).toHaveBeenCalledExactlyOnceWith(
      [
        { command: "list", description: "Followed fics and the retry queue" },
        { command: "drop", description: "Stop following a fic" },
        { command: "status", description: "Queue and daily check summary" },
      ],
      { scope: { type: "chat", chat_id: OWNER } },
    );
    expect(commandsMessages.menu.map((m) => m.command)).toEqual(["list", "drop", "status"]);
  });

  it("a failing setMyCommands is logged with warn (to the given logger) and does not throw", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const setMyCommands = vi.fn().mockRejectedValue(new Error("network down"));
    await expect(registerCommandMenu({ setMyCommands }, OWNER, logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("defaults to the shared logger", async () => {
    const warn = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});
    await registerCommandMenu({ setMyCommands: vi.fn().mockRejectedValue(new Error("x")) }, OWNER);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

// Keeps the existing helper exercised alongside the new keyboard code paths.
describe("uf keyboard unchanged", () => {
  it("unfollowKeyboard is still uf:<id>", () => {
    expect(unfollowKeyboard("5").inline_keyboard).toEqual([[{ text: "Unfollow", callback_data: "uf:5" }]]);
  });
});
