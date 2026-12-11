# Design — Feature 7: `/list`, `/drop`, `/status`

Implements [requirements.md](./requirements.md) (approved 2026-12-11). Findings in [research.md](./research.md). Project rules in [_principles.md](../_principles.md).

> **Status: draft, pending the owner's review. Next: tasks.md.**

## Decisions from the research

- **Commands are handled in `telegram`, formatted in a new `commands` context.** `telegram` only maps updates to calls and abstract replies to grammY objects, as it already does for the pipeline's `DeliveryAction`. Formatting the list, the status and the drop buttons is pure code in `src/commands/`, testable without grammY.
- **Commands only match text messages.** They are registered as `bot.on("message:text").command([...])`, before the existing `message:text` handler. A plain `bot.command(...)` would also match a document whose caption starts with `/list`, and that document must keep reaching the document flow. A text that is not one of the three commands (including `/foo`) falls through to the pipeline unchanged (R2.3).
- **`/drop` gets its own button prefix, `dr:<work id>`.** The `uf:` handler removes the whole keyboard (research §2), which is right for a delivery message and wrong for a list. `dr:` unfollows through the same `Follows.unfollow` and the same messages, and then removes only the tapped button (R4.4, R4.5).
- **`DailyCheck` gains a read-only `snapshot()`.** Its state is private today (research §3). `/status` needs the last check, whether a run is in progress, how many fics are left and the next time.
- **The command menu is registered for the owner's chat only.** `setMyCommands` with scope `{ type: "chat", chat_id: ownerId }`. The default scope would show the menu to any stranger who opens the bot, which would reveal that the bot exists and what it does (feature 1, R1.1).
- **Times are formatted with `Intl.DateTimeFormat` in the process time zone** (the Mac's), with the zone injectable so tests are deterministic (R2.6).

## Flow

```
owner: /list ──► telegram: on("message:text").command("list")
                   └─► commands.list() ─► string[] (one or more messages) ─► ctx.reply × n

owner: /status ─► commands.status() ─► string ─► ctx.reply

owner: /drop ──► commands.drop() ─► { text, buttons: {label, workId}[] }[]
                   └─► telegram maps buttons to an InlineKeyboard of `dr:<id>` rows ─► ctx.reply × n

owner taps dr:<id> ─► answerCallbackQuery
                   └─► follows.unfollow(id)          (same promise chain as Unfollow and the daily check)
                         ├─ unfollowed ─► edit the message's keyboard without that row; reply "OK, I'm no longer following …"
                         ├─ not-followed ─► reply "I wasn't following that fic…"; keyboard unchanged
                         └─ write error ─► reply followSaveFailed; keyboard unchanged
```

## Layout (DDD)

```
src/commands/            (new context)
  index.ts               public API: createCommands, type Commands, type DropPage, messages
  commands.ts            createCommands(deps): list / drop / status
  format.ts              pure helpers: time formatting, message splitting, labels
  messages.ts            every text of the three commands
src/daily-check/daily-check.ts   + snapshot()
src/telegram/bot.ts              command handlers, dr: tap handler, setMyCommands helper
src/index.ts                     builds `commands` from the daemon and passes it to createBot; registers the menu
```

`commands` depends on the public APIs of `follows`, `retry-queue` and `daily-check` only. Nothing depends on `commands` except `telegram` and `index.ts`.

## Modules

### `src/daily-check/daily-check.ts`

```ts
export type DailyCheckSnapshot = {
  lastCheckAt?: number;   // when the last check started (R5.1)
  running: boolean;       // a run is in progress right now
  remaining: number;      // fics still to check in the current or paused check
  retryAt?: number;       // a paused check resumes at this time (remaining > 0)
  nextAt?: number;        // the next scheduled daily check (nextScheduledAfter(now, time))
};
snapshot(): DailyCheckSnapshot;
```

Read-only: it copies values from the in-memory state, writes nothing and arms nothing. `nextAt` is computed from the schedule, not from `nextWakeAt()`, because `nextWakeAt()` is `undefined` during a run and is the earlier of the retry and the schedule.

### `src/commands/commands.ts`

```ts
export type CommandsDeps = {
  follows: Pick<Follows, "list">;
  queue: Pick<Queue, "items" | "cooldownUntil">;
  dailyCheck?: Pick<DailyCheck, "snapshot">;  // undefined when dailyCheckTime is invalid (feature 6)
  now?: () => number;
  timeZone?: string;                          // tests only; production uses the process zone
};
export type DropPage = { text: string; buttons: { label: string; workId: string }[] };
export type Commands = {
  list(): string[];        // R3: one or more messages, each ≤ 4096 characters
  drop(): DropPage[];      // R4.1/R4.2: one page per message; no buttons when nothing is followed
  status(): string;        // R5
};
```

- **`list()`** (R3): "Following (N)" section, followed fics sorted by `followedAt` ascending, one line each: `• Title — Author, 12 chapters`. Then "Retry queue (N)" section, items in queue order, one line each: `• Title — waiting to send to the Kindle, next try today 14:30`; a download-stage item has no title, so its line starts with the work URL and says `waiting to download`; a deferred item adds `(AO3 rate limit)`. Empty sections use the R3.4 lines. Splitting: lines are joined into messages of at most 4000 characters (a margin under 4096); a line is never cut. A single line longer than the limit cannot happen with AO3 titles, but if it did it would be truncated with `…` so the reply is still sent.
- **`drop()`** (R4): pages of at most 50 buttons, in `/list` order. The first page's text is "Tap a fic to stop following it:", later pages "More:". Labels are the title, truncated to 60 characters with `…`. When nothing is followed: one page, text "You're not following any fic.", no buttons. 50 is a deliberate cap well below Telegram's inline-keyboard limit; the real limit is confirmed while implementing (research §5).
- **`status()`** (R5): one message, lines in this order:
  - `Following: N fics` (`1 fic`)
  - `Retry queue: D to download · S to send`
  - `AO3 rate limit: waiting until <time>`: only while `cooldownUntil()` is defined
  - `Last daily check: <time>` or `Last daily check: none yet`
  - one of: `Next daily check: <time>` · `Daily check: running, N fics left` · `Daily check: paused until <time>, N fics left`
  - when `dailyCheck` is undefined, the last two lines become one: `Daily check: off (dailyCheckTime is not valid)`. Requirements do not name this case; it is the only truthful answer when feature 6 disabled the check.

### `src/commands/format.ts`

- `formatWhen(at, now, timeZone?)` → `today 14:30`, `tomorrow 02:00`, `yesterday 09:00`, otherwise `Dec 14, 09:00`. 24-hour clock, the day decided in the given zone (R2.6).
- `splitMessages(lines, limit)` → `string[]`, never cutting a line (R3.5).
- `truncate(text, max)`.

### `src/telegram/bot.ts`

- `createBot` gains an optional `commands?: Commands` (like `follows`). When given, it registers, after `ownerOnly` and before `message:text`:
  - `bot.on("message:text").command("list" | "drop" | "status", …)`. grammY is expected to match `/list@<botname>` when the suffix is this bot's username and to leave the rest of the text in `ctx.match`, which is ignored (R2.1, R2.2). Not yet checked in grammY's source: the first implementation task pins both behaviors (and that the filtered `.command` ignores captions) with tests before building on them.
  - `bot.callbackQuery(DROP_DATA, dropTapHandler(follows, …))` with `DROP_DATA = /^dr:(\d{1,12})$/`.
- `dropTapHandler`: answers the query first, calls `follows.unfollow`, and on `unfollowed` edits the message's keyboard to the current `callback_query.message.reply_markup` minus the tapped row (no markup when it was the last one) (R4.5). `not-followed` → `notFollowing` reply, no edit (R4.6). A thrown write error → `followSaveFailed`, no edit (R4.7). It uses the existing `followsMessages`, so the texts match the Unfollow button's.
- Every `ctx.reply` and edit failure is caught and logged with `warn`, never retried (R6.1), like the existing handlers.
- `registerCommandMenu(api, ownerId)` → `setMyCommands([{list, …}, {drop, …}, {status, …}], { scope: { type: "chat", chat_id: ownerId } })`, its failure logged (R2.5). Descriptions: "Followed fics and the retry queue", "Stop following a fic", "Queue and daily check summary".

### `src/index.ts`

Builds `createCommands({ follows: daemon.follows, queue: daemon.queue, dailyCheck: daemon.dailyCheck })`, passes it to `createBot`, and calls `registerCommandMenu` once, not awaited before polling (a slow or failing call must not delay the bot).

## Concurrency

- `list()` and `status()` read synchronous in-memory snapshots (`Follows.list()`, `Queue.items()`, `snapshot()`); they never wait on a write, so they cannot block or interleave with the queue, the daily check or a tap.
- A `dr:` tap goes through `Follows.unfollow`, which runs on the follows promise chain shared with queue retries, the daily check's auto-unfollow and Follow/Unfollow taps (research §3). A fic auto-unfollowed by the daily check between `/drop` and the tap gets the `not-followed` reply (R4.6).
- A fic dropped while a daily check is running is skipped by that run: the run looks each fic up in `follows.list()` and skips one that is no longer followed (feature 6, R9.7, `daily-check.ts:175-178`). R4.9 needs no new code, only a test.
- Dropping never touches the queue (R4.8): `commands` has no access to `Queue.remove`.

## Error handling, summarized

| Case | Behavior |
| --- | --- |
| Stranger sends a command or taps `dr:` | Dropped by `ownerOnly`, no reply (R1.1) |
| `setMyCommands` fails | `warn` log, the daemon keeps running, commands still work typed (R2.5) |
| A reply or keyboard edit fails | `warn` log, no retry (R6.1) |
| Follows file write fails on a drop | `followSaveFailed` reply, keyboard unchanged (R4.7) |
| Tap on a fic no longer followed | `notFollowing` reply, nothing changes (R4.6) |
| Daily check disabled | `/status` says so (see `status()`) |

## Risk

- **Shared routing (Task Size item 3):** every text message passes through the new command handlers first. A regression would change how links or unknown commands are handled. Covered by tests that an AO3 link, `/foo` and a document captioned `/list` behave as before (criterion 12).
- No stored-data format changes: `follows.json`, `queue.json` and `daily-check.json` are read as they are; only `follows.json` is written, through the existing unfollow.

## Testing approach

- `src/commands/*.test.ts`: pure tests of `list`, `drop`, `status` and the format helpers with fixed `now` and `timeZone` (criteria 2–4, 7, 9, 10, 14, 15), including the 4096 split and the 50-button pages.
- `src/daily-check/daily-check.test.ts`: `snapshot()` before any check, during a run, while paused, after a run; and that it writes nothing.
- `src/telegram/bot.commands.test.ts`, in the style of `bot.follow.test.ts` (fake API transport): the three commands, `@botname` and trailing words (criterion 11), a stranger (criterion 1), `/foo`, an AO3 link and a captioned document reaching their old handlers (criterion 12), drop tap success with the remaining buttons (criterion 5), not-followed (criterion 6), write failure (R4.7), reply failure logged (R6.1), `setMyCommands` scope and its failure (criterion 13, R2.5).
- One daemon-level test: drop a fic that has an update in the queue, and the queue item is untouched (criterion 8); drop during a daily-check run, and the fic is skipped (R4.9).
- Manual on the real bot: the `/` menu (criterion 13), times against the Mac's clock (criterion 14), and a real `/drop` tap.

## What this design deliberately leaves out

- Pagination with "next/previous" buttons: long lists become several messages instead.
- Showing daily-check update details (`updateFrom → updateTo`) in `/list`.
- Any action on queue items.
