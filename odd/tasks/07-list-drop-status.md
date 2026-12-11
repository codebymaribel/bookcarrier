# Feature 7 — `/list`, `/drop`, `/status` commands

Will implement docs/specs/07-list-drop-status (research.md, requirements.md, design.md, tasks.md, all pending). Branch `feature/07-list-drop-status`, cut from `main` at 7cf62ca (feature 6 merged as #12).
Those spec files will be the verbatim source of every requirement; the S# below point at them instead of copying them.

## Specs

- S1: requirements.md, whole document, once the owner approves it.

## Tasks

- [x] T1 research.md + requirements.md draft (after the owner's product decisions) — S1 — inline (explorer unavailable), uncommitted
- [x] T2 owner review of requirements — S1 — owner (approved 2026-12-11)
- [x] T3 design.md — S1 (approved 2026-12-11)
- [x] T4 tasks.md (implementation tasks, each with its test) — S1 (approved 2026-12-11)
- [x] I implementation: docs/specs/07-list-drop-status/tasks.md — T1–T5 inline, T6–T8 and T9–T10 by gentle-ai-worker; all staged, uncommitted
- [x] M manual verification checklist (tasks.md) — owner (2026-12-11)

## Log

- L1 (user): "listo, pasemos a la 7"
- L2 (context): roadmap row 7 in README.md/README.es.md: "Comandos `/list`, `/drop`, `/status`" (Planned). Numbering fixed during feature 5: 5 = Follow, 6 = daily check, 7 = /list /drop /status.
- L3 (evidence): the read-only explorer (gentle-ai-explore) failed with a provider quota error before mapping the code; not retried. Code facts will be gathered during T1.
- L4 (user decisions, 2026-12-05): /list: "Las dos cosas, en secciones" (followed fics first, then the pending retry queue); /drop: "Dejar de seguir un fic" (only unfollows; does not touch the queue); choosing in /drop: "Botones con la lista" (one button per followed fic); /status: "Resumen + revisión diaria" (queue counts per stage, 429 deferral and until when, last and next daily check; no live Kindle probe).
- L5 (user): "dale" (twice) after the explorer quota failures; the explorer failed again with quota on relaunch, so the code map for T1 was gathered inline with bounded reads. Drafted docs/specs/07-list-drop-status/research.md and requirements.md (R1–R6, 12 acceptance criteria, open questions Q1–Q5). Finding: an Unfollow tap removes the whole keyboard of its message (src/telegram/bot.ts:139), which matters for a multi-button /drop list (Q1); daily-check state has no public read accessor (needed by /status).
- L6 (user answers, 2026-12-11): Q1 "Quedan los demás (recomendado)"; Q2 "Hora local de la Mac (recomendado)"; Q3 "Sí (recomendado)"; Q4 "Sin confirmación (recomendado)". Applied to requirements.md (R2.5, R2.6, R4.5, R4.5a, criteria 13–14). Q5 (followed count in /status) still open.
- L7 (user, 2026-12-11): Q5 "si" (add "Following: N fics" to /status, R5.1 and criterion 15); requirements "aprobado".
- L8 (agent): design.md drafted (pending owner review). Key choices: new `src/commands/` context for formatting; commands registered as `bot.on("message:text").command(...)` so a captioned document still reaches the document flow; new `dr:<workId>` button prefix that removes only the tapped row; `DailyCheck.snapshot()`; `setMyCommands` scoped to the owner's chat; /status says "Daily check: off" when dailyCheckTime is invalid (not named in requirements); /drop pages of at most 50 buttons; R4.9 already covered by feature 6 R9.7 (test only).
- L9 (user): design "aprobado". tasks.md drafted: T1 format helpers, T2 DailyCheck.snapshot, T3 list, T4 status, T5 drop, T6 telegram command handlers (shared code, pins grammY @botname/caption behavior first), T7 dr: tap handler, T8 setMyCommands + wiring, T9 e2e, T10 README docs; manual checklist; coverage tables.
- L10 (user): tasks.md "dale" (approved; start implementation). T1 format helpers, T2 DailyCheck.snapshot (nextAt = today's scheduled time while a check is due but not started, else next after now), T3–T5 src/commands/ (list/status/drop) implemented test-first (RED observed: missing modules / missing snapshot). `pnpm typecheck` clean; `pnpm test` 41 files, 1006 tests pass. Note: shell runs Node v26 (nvm did not switch to 24); engine warning only.
- L11 (evidence): T6–T8 (worker): bot.ts commands on message:text only, dr:<workId> tap removes only that row, registerCommandMenu scoped to owner chat, index.ts wiring; grammY @botname/caption behavior pinned by tests as designed. T9–T10 (worker): src/app/commands.e2e.test.ts (R4.8, R4.9, real contexts) and README EN/ES "Bot commands" sections. `pnpm typecheck` clean; `pnpm test` 43 files / 1033 tests pass.
- L12 (verification): Risk: item 3 (every text now passes through the command handlers first). Native assess unassessable (untracked proposal.md); escalated item 3 → independent gentle-ai-verify: no blocking findings; R1–R6 PASS; criteria 1–12, 15 PASS, 13–14 NOT-AUTOMATED (manual M); differential probe of 17 updates vs main 7cf62ca byte-identical. Advisory fixed: README layout trees now list src/commands/ and the bot.ts commands. Other advisories left as notes: a due-but-not-started check shows today's past time as "Next daily check" (intended); a dr: tap on a message without reply_markup edits to no keyboard (edge).
- L13 (user, manual check): "Intento hacer eso pero cuando escribo slash en el telegram no sale ningun comando". Cause: dist/ was from 2026-12-05 (before feature 7); `bookcarrierctl restart` runs dist/ without building. Ran `pnpm build` (dist now has commands/ and registerCommandMenu); manual checklist step 1 now says to build first.
- L14 (user): "listas las pruebas, todo OK" — manual checklist passed; tasks.md manual items ticked; roadmap row 7 marked done in README.md/README.es.md. Pending: owner signs the work-unit commits, then native review of the telegram commit (RDD, risk item 3).
- L15 (user): "listos los commits": a86bcef spec, facc6d4 commands+snapshot, ce0996e telegram routing, 7db8e33 e2e+docs. Native assess over facc6d4..HEAD (committed): risk medium, reviewDue false (under_budget), so no native review started; risk item 3 was already covered by the independent verifier (L12). Feature 7 closed; push/PR are owner decisions.
- L16 (user): "divide los pr". Chain stacked to main (feature 4 precedent): branches feature/07-commands-1-spec (a86bcef), -2-replies (facc6d4), -3-telegram (ce0996e), -4-e2e-docs (7db8e33); each slice typechecks and passes the suite at its own commit (1006 / 1030 / 1033 tests). The agent's `git push` was refused by the gentle-pi RDD pre-delivery guard ("Select the actual committed range…") even after assess with committedOnly (base 7cf62ca and ce0996e); not bypassed. PR bodies drafted in /tmp/bc-pr7/pr1-4.md; owner to push and open the PRs.
