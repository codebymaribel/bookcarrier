import { describe, expect, it, vi } from "vitest";
import type { DailyCheckSnapshot } from "../daily-check/index.js";
import type { FollowedFic } from "../follows/index.js";
import type { QueueItem } from "../retry-queue/index.js";
import { createCommands, type CommandsDeps } from "./commands.js";

const TZ = "America/Argentina/Buenos_Aires"; // UTC−3
/** 2026-12-11 14:30 local. */
const NOW = Date.UTC(2026, 11, 11, 17, 30);
const MIN = 60_000;

function fic(id: number, followedAt: number, extra: Partial<FollowedFic> = {}): FollowedFic {
  return {
    workId: String(id),
    url: `https://archiveofourown.org/works/${id}`,
    title: `Fic ${id}`,
    author: `Author ${id}`,
    chapters: 12,
    status: "in-progress",
    followedAt,
    updatedAt: followedAt,
    ...extra,
  };
}

function item(id: number, extra: Partial<QueueItem> = {}): QueueItem {
  return {
    id: `uuid-${id}`,
    url: `https://archiveofourown.org/works/${id}`,
    stage: "download",
    attempts: 0,
    firstQueuedAt: NOW - 10 * MIN,
    nextAttemptAt: NOW + 30 * MIN, // today 15:00
    lastError: "boom",
    ...extra,
  };
}

function setup(
  opts: {
    fics?: FollowedFic[];
    items?: QueueItem[];
    cooldownUntil?: number;
    snapshot?: DailyCheckSnapshot | "off";
  } = {},
) {
  const follows = { list: vi.fn(() => opts.fics ?? []) };
  const queue = { items: vi.fn(() => opts.items ?? []), cooldownUntil: vi.fn(() => opts.cooldownUntil) };
  const snap: DailyCheckSnapshot = { running: false, remaining: 0, nextAt: Date.UTC(2026, 11, 12, 12, 0) };
  const deps: CommandsDeps = { follows, queue, now: () => NOW, timeZone: TZ };
  if (opts.snapshot !== "off") deps.dailyCheck = { snapshot: () => (opts.snapshot as DailyCheckSnapshot | undefined) ?? snap };
  return { commands: createCommands(deps), follows, queue };
}

describe("list() (R3, criteria 2–4)", () => {
  it("shows the followed fics oldest first, then the queue, each section with its count", () => {
    const { commands } = setup({
      fics: [fic(2, 200, { chapters: 1 }), fic(1, 100)],
      items: [item(7)],
    });
    expect(commands.list()).toEqual([
      [
        "Following (2)",
        "• Fic 1 — Author 1, 12 chapters",
        "• Fic 2 — Author 2, 1 chapter",
        "",
        "Retry queue (1)",
        "• https://archiveofourown.org/works/7 — waiting to download, next try today 15:00",
      ].join("\n"),
    ]);
  });

  it("an upload-stage item shows its title; a deferred one says it waits for AO3's rate limit", () => {
    const { commands } = setup({
      items: [
        item(1, { stage: "upload", title: "Stored Title", epubPath: "/x.epub" }),
        item(2, { deferred: true, nextAttemptAt: Date.UTC(2026, 11, 12, 5, 0) }),
      ],
    });
    const [text] = commands.list();
    expect(text).toContain("• Stored Title — waiting to send to the Kindle, next try today 15:00");
    expect(text).toContain(
      "• https://archiveofourown.org/works/2 — waiting to download (AO3 rate limit), next try tomorrow 02:00",
    );
  });

  it("a queued document shows its file name and waits for the Kindle (kindle-wait-queue S8)", () => {
    const { commands } = setup({
      items: [
        item(1, {
          url: "document:Libro.pdf",
          stage: "upload",
          title: "Libro.pdf",
          epubPath: "/spool/1/Libro.pdf",
          kind: "document",
          remoteFolder: "/mnt/us/documents/pdfs/",
          fileName: "Libro.pdf",
        }),
      ],
    });
    const [text] = commands.list();
    expect(text).toContain("• Libro.pdf — waiting to send to the Kindle, next try today 15:00");
    expect(commands.status()).toContain("1");
  });

  it("a queued document waiting for the owner's answer says so (kindle-wait-queue S5)", () => {
    const { commands } = setup({
      items: [
        item(1, {
          url: "document:Libro.pdf",
          stage: "upload",
          title: "Libro.pdf",
          kind: "document",
          remoteFolder: "/mnt/us/documents/pdfs/",
          fileName: "Libro.pdf",
          awaitingDecision: true,
        }),
      ],
    });
    const [text] = commands.list();
    expect(text).toContain("• Libro.pdf — waiting for your answer: Replace or keep the copy on the Kindle");
    expect(text).not.toContain("next try");
  });

  it("empty sections say so instead of being omitted (criterion 3)", () => {
    const { commands } = setup();
    expect(commands.list()).toEqual([
      ["Following (0)", "You're not following any fic.", "", "Retry queue (0)", "The retry queue is empty."].join("\n"),
    ]);
  });

  it("a long list is split into several messages under 4096 characters, no fic cut (criterion 4)", () => {
    const fics = Array.from({ length: 120 }, (_, i) => fic(i + 1, i, { title: `${"Long title ".repeat(6)}${i + 1}` }));
    const { commands } = setup({ fics });
    const messages = commands.list();
    expect(messages.length).toBeGreaterThan(1);
    for (const m of messages) expect(m.length).toBeLessThanOrEqual(4096);
    const lines = messages.join("\n").split("\n");
    for (let i = 1; i <= 120; i++) {
      expect(lines.filter((l) => l.startsWith("• ") && l.includes(`Long title ${i} —`))).toHaveLength(1);
    }
  });

  it("titles are kept literally (plain text, no escaping)", () => {
    const { commands } = setup({ fics: [fic(1, 1, { title: "A_B *C* [D](x)" })] });
    expect(commands.list()[0]).toContain("• A_B *C* [D](x) — Author 1");
  });
});

describe("status() (R5, criteria 9, 10, 15)", () => {
  it("followed count, queue by stage and the AO3 deferral line (criteria 9, 15)", () => {
    const { commands } = setup({
      fics: [fic(1, 1), fic(2, 2), fic(3, 3)],
      items: [item(1), item(2, { stage: "upload", title: "T" }), item(3, { stage: "upload", title: "U" })],
      cooldownUntil: Date.UTC(2026, 11, 11, 21, 0),
    });
    expect(commands.status()).toBe(
      [
        "Following: 3 fics",
        "Retry queue: 1 to download · 2 to send",
        "AO3 rate limit: waiting until today 18:00",
        "Last daily check: none yet",
        "Next daily check: tomorrow 09:00",
      ].join("\n"),
    );
  });

  it("1 fic / 0 fics, and no deferral line when AO3 is not cooling down (criterion 15)", () => {
    expect(setup({ fics: [fic(1, 1)] }).commands.status()).toContain("Following: 1 fic\n");
    const none = setup().commands.status();
    expect(none).toContain("Following: 0 fics");
    expect(none).toContain("Retry queue: 0 to download · 0 to send");
    expect(none).not.toContain("AO3 rate limit");
  });

  it("the last check, a running check and a paused check (criterion 10)", () => {
    const last = Date.UTC(2026, 11, 11, 12, 0); // today 09:00
    const done = setup({ snapshot: { lastCheckAt: last, running: false, remaining: 0, nextAt: last + 86_400_000 } });
    expect(done.commands.status()).toContain("Last daily check: today 09:00\nNext daily check: tomorrow 09:00");

    const running = setup({ snapshot: { lastCheckAt: last, running: true, remaining: 4, nextAt: last + 86_400_000 } });
    expect(running.commands.status()).toContain("Daily check: running, 4 fics left");
    expect(running.commands.status()).not.toContain("Next daily check");

    const paused = setup({
      snapshot: { lastCheckAt: last, running: false, remaining: 1, retryAt: NOW + 60 * MIN, nextAt: last + 86_400_000 },
    });
    expect(paused.commands.status()).toContain("Daily check: paused until today 15:30, 1 fic left");
  });

  it("says the daily check is off when it is disabled", () => {
    const text = setup({ snapshot: "off" }).commands.status();
    expect(text).toContain("Daily check: off (dailyCheckTime is not valid)");
    expect(text).not.toContain("Last daily check");
  });
});

describe("drop() (R4.1, R4.2, criteria 5, 7)", () => {
  it("one button per followed fic, in /list order, with the title as label", () => {
    const { commands } = setup({ fics: [fic(3, 300), fic(1, 100), fic(2, 200)] });
    expect(commands.drop()).toEqual([
      {
        text: "Tap a fic to stop following it:",
        buttons: [
          { label: "Fic 1", workId: "1" },
          { label: "Fic 2", workId: "2" },
          { label: "Fic 3", workId: "3" },
        ],
      },
    ]);
  });

  it("nothing followed → one page with no buttons (criterion 7)", () => {
    expect(setup().commands.drop()).toEqual([{ text: "You're not following any fic.", buttons: [] }]);
  });

  it("pages of at most 50 buttons; later pages say More:; long titles are truncated", () => {
    const fics = Array.from({ length: 120 }, (_, i) => fic(i + 1, i, { title: "x".repeat(61) }));
    const pages = setup({ fics }).commands.drop();
    expect(pages.map((p) => p.buttons.length)).toEqual([50, 50, 20]);
    expect(pages.map((p) => p.text)).toEqual(["Tap a fic to stop following it:", "More:", "More:"]);
    expect(pages[0]?.buttons[0]?.label).toBe(`${"x".repeat(59)}…`);
    expect(pages[2]?.buttons.at(-1)?.workId).toBe("120");
  });
});

describe("read-only (R3.6, R5.2)", () => {
  it("the deps offer no write method, and every call only reads", () => {
    const { commands, follows, queue } = setup({ fics: [fic(1, 1)], items: [item(1)] });
    commands.list();
    commands.status();
    commands.drop();
    expect(Object.keys(follows)).toEqual(["list"]);
    expect(Object.keys(queue)).toEqual(["items", "cooldownUntil"]);
  });
});
