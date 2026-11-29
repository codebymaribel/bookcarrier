# Feature 6 — Daily update check

Implements docs/specs/06-daily-check (research.md, requirements.md; design.md and tasks.md pending). Branch `feature/06-daily-check`, cut from `main` at 7d147a5 (feature 5 merged as #11).
Those spec files are the verbatim source of every requirement; the S# below point at them instead of copying them.

## Specs

- S1: requirements.md, whole document, once the owner approves it.

## Tasks

- [x] T1 research.md + requirements.md draft — S1 — worker
- [x] T2 owner review of requirements — S1 — owner
- [x] T3 design.md — S1
- [x] T4 tasks.md (implementation tasks, each with its test) — S1
- [ ] I1–I17 implementation: docs/specs/06-daily-check/tasks.md T1–T17

## Log

- L1 (user): "ok, pasamos al siguiente feature"
- L2 (context): feature 6 = daily update check (numbering fixed in feature 5). Inherited from feature 5: check each followed fic with `--meta-only`, download the whole fic only when `numChapters` grew (05 research §4); do not hit AO3 while any queue item is deferred (05 research §2, #7); a followed fic found Completed is unfollowed and the owner told (05 requirements R6.5).
- L3 (user decisions): new chapters: "Lo baja y lo manda al Kindle"; schedule: "Una vez por dia, con retry si no se alcanza ao3 o la kindle"; notifications: "Un mensaje por fic actualizado"; deleted fic (404): "Lo deja de seguir y te avisa".
- L4 (user decisions): time: "Hora fija configurable, quizas en hora local del usuario? o utc" → agent recommended the Mac's local time, default "09:00", open to change in review; Kindle unreachable: "Sí, la misma cola" (feature 2 retry queue); AO3 fails mid-check: "Cortar y reintentar los que faltan cada 2 h" (until done or the next daily check; no AO3 while anything is deferred).
- L5 (user answers, 2026-11-28): (1) updated-fic message: "Te envié un capitulo nuevo de "titulo"!!"; (2) first run with no state when the time already passed today: "Sí, chequea en el acto"; (3) a single fic failing with an error that is neither 429 nor network (e.g. 403, 5xx): "Saltea ese fic y sigue con el resto"; (4) AO3 reports fewer chapters than stored: "Actualiza el conteo hacia abajo, sin avisar".
- L6 (decisions, agent defaults the owner accepted by not objecting): pause between fics 60 s by default (configurable); a new daily check discards the previous check's remaining list while the fic in flight finishes; while the queue is deferred, wait until the later of the cooldown end and `deferredRetryMs`; unreadable metadata for several days → log only; separate state file `~/.bookcarrier/daily-check.json` (configurable path field); a check postponed up to 24 h → silence, log only.
- L7 (user answers, 2026-11-28, to the design questions): (1) DST / nonexistent local time: "hora utc mejor"; (2) the retry queue gave up on a check's update download: "No reencolar el mismo conteo"; (3) update download failing with 403/5xx: "Sí" (goes to the retry queue like a manually sent link, the check continues); (4) wording adjustments (R6.5 "fails with 429, a network error or a timeout"; R3.5/R9.2 no AO3 request and no file I/O on each timer wake-up): "Sí, aplicalos".
- L8 (decision): `dailyCheckTime` is in UTC, default `"12:00"` UTC (= 09:00 in Argentina, UTC−3, so the morning check is kept; the owner can change it); it supersedes L4's local-time recommendation; the DST requirement (R3.3 and criterion 5) is removed; a fic the queue gave up on is remembered per chapter count and not re-enqueued (new R6.8, criterion 25); 403/5xx on the update download is explicit (R6.9, criterion 26). Applied to requirements.md, design.md and research.md.
- L9 (user answer): permanent failure on the first attempt of a check-started download → "Sí, una vez, como con un link manual"; also recorded like a give-up (R6.8).
- L10 (user feedback, verbatim): "R2.2 -> the system shall not start BUT leave a warning log entry"; "R5.8 -> delete the previous version and download the new one (its a rare use case)"; "R6.4 -> the system must skip it, not check it with fanficfare at all"; "R7.1 -> the complete status can be checked when it downloads the new chapter (to avoid an additional run just to see it was already complete)"; "R8 -> if the fic is deleted in AO3. We notify the owner but dont delete it from the kindle. We delete it from our queue system."
- L11 (user clarifications): R2.2 what does not start is "the request to fanficfare"; R7.1 for a Completed fic with no new chapters: "unfollow it and notify the user that its complete"; R5.8 message: "Yes, the normal delivery message".
- L12 (user): "can we discuss the R6.4 i want to be clear what the system is going to do from F1 to this feature before marking the requirements as done."
- L13 (user answers): a fic skipped by R6.4 → "Next daily check" (it counts as done for that day's check: not kept in the remaining list nor retried every 2 h; the queue delivery already updates its stored count); a manual link the queue gave up on → "Yes, treat it normally" (no R6.8 record for manual-link give-ups; the next check checks it and, if chapters grew, enqueues an update).
- L14 (user): "ok" → requirements and design approved; tasks.md written.
- L15 (user): "ok" → tasks.md approved; implementation started. Commit policy: owner chose "I commit each batch myself" (signed commits); the agent stages verified batches and hands over the exact commands.
- L16 (evidence): T1–T2 (src/fanfic failure classes + meta-check), T3 (config fields + configWarnings), T4 (src/daily-check/schedule.ts) by three parallel workers with disjoint surfaces; combined suite 770 passed, typecheck clean. Network-error stderr patterns are synthetic until a real offline capture (manual checklist).
- L17 (evidence): batch 2 by three parallel workers: T5–T7 (FicMeta.remoteFile, follows list()/remoteFile, queue updateFrom/updateTo/replaces), T8 (removeFromKindle via shared runRemote in kindle/ssh.ts; existsOnKindle tests unchanged), T9 (daily-check state + messages, deliveredNewChapters). One existing assertion extended: downloader "valid <epub>.json → meta" now expects remoteFile (forced by T5). Combined: typecheck clean, 825 passed.
- L18 (evidence): T10–T12 (pipeline: extracted deliver body, checkMeta/discardQueued/deliverUpdate in the exclusive chain, message choice, gaveUp/deliveredManually hooks, replacement delete) by one worker; existing pipeline/telegram/app assertions unchanged (fixtures only); fetchMeta/removeFromKindle deps optional until T15. Parent re-ran the suite 4x: 890 passed each time (worker had seen one unnamed failure once; not reproduced). Diff ~300 src + ~770 test lines in one file pair, committed as one unit.
- L19 (evidence): T13–T14 (src/daily-check/daily-check.ts scheduler/loop/decisions + index.ts; fanfic/index.ts exports FicRef, MetaCheck, UpdateRequest, UpdateDelivery, DownloadLaunchError) by one worker; 56 tests with fake clock/pipeline/follows and a temp-dir store. Worker ran the suite 3x (946 passed each); parent re-ran once. ~410 src + ~1000 test lines, one commit (not split along T13/T14 in the file). Noted choices: in-queue from deliverUpdate skips the pause; the pause runs before the new-day check.
- L20 (evidence): T15–T16 (daemon wiring: configWarnings WARN, check built only with a valid time, fetchMeta/removeFromKindle/updates hooks passed, start/stop; 7 e2e tests in src/app/daily-check.e2e.test.ts) and T17 (config.example.json, README EN/ES daily-check section + roadmap row 6 in progress, docs/fanficfare.md metadata-only section) by two parallel workers. Owner README edits (roadmap row 8, Calibre) preserved. Pre-existing timing-sensitive test/bookcarrierctl.test.ts "stop: PID stays → exit 1…" failed once in 6 full runs (feature 4 test, untouched).
