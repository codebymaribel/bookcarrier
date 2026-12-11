# Feature 8 — Hosts layer and the Termux host (Mi Box S)

Will implement docs/specs/08-termux-host (research.md, requirements.md, design.md, tasks.md, all pending). Branch `feature/08-termux-host`, cut from `docs/roadmap-drop-feature-8` at a9d7d7b (main 4d1ca35 + roadmap without the old Calibre row 8).
The owner's field report docs/specs/08-termux-host/field-report.es.md is the verbatim source of the findings; the spec files will be the source of every requirement.

## Specs

- S1: requirements.md, whole document, once the owner approves it.

## Tasks

- [x] T1 research.md + requirements.md draft (after the owner's product decisions) — S1 — inline (explorer quota), uncommitted
- [x] T2 owner review of requirements — S1 — owner (approved 2026-12-11)
- [x] T3 design.md — S1 (approved 2026-12-11)
- [ ] T4 tasks.md (implementation tasks, each with its test) — S1 — drafted T1–T6, pending owner review
- [ ] I implementation: docs/specs/08-termux-host/tasks.md
- [ ] M 48 h run and forced cases on the box — owner

## Log

- L1 (user, 2026-12-11): "hice pruebas con el tv box y traigo respuestas para formular los docs para el feature." followed by the full field report, stored verbatim in docs/specs/08-termux-host/field-report.es.md.
- L2 (context): the old roadmap row 8 (Calibre formatting) was dropped by the owner ("sacame del roadmap el feature 8 que no lo usare", commit a9d7d7b), so this feature takes number 8. The report proposed `07-termux-host`; 07 is `/list` `/drop` `/status`.
- L3 (user decisions, 2026-12-11): Mac role: "Solo el box" (the Mac only builds and deploys; LaunchAgent and SwiftBar leave the guide); control on the box: "Script propio tipo bookcarrierctl (recomendado)" (status/start/stop/restart/logs over sv, with tests); from the Mac: "Deploy + estado por SSH (recomendado)"; box address: "Alias en ~/.ssh/config (recomendado)" (Host bookcarrier-box with IP, port 8022, user and key).
- L4 (user decisions, 2026-12-11): existing Mac host files (bin/bookcarrierctl, launchd plist template, SwiftBar plugin and their tests): "Borrarlo del repo (recomendado)"; box control script name: "bookcarrierctl (recomendado)" (same name and subcommands, rewritten for runit); Node 26: "Fuera de alcance (recomendado)" (stay on nodejs-lts 24; relax engines in a later task).
- L5 (agent): gentle-ai-explore failed with provider quota; repo mapped inline with bounded reads. Drafted research.md (box facts from the report + repo map: Mac artifacts to delete, exit codes 0/1 at src/index.ts, logger stdout/stderr, ~/.bookcarrier paths, Mac-specific text at src/app/binaries.ts:61 and comments) and requirements.md (R1 runit service + finish + boot script, R2 box bookcarrierctl, R3 Mac deploy/status/logs via `bookcarrier-box` alias, R4 host-neutral text, R5 removal of Mac host + migration step, R6 install guide; 10 acceptance criteria; open Q1 Mac command name, Q2 relaunch delay, Q3 deploy folder, Q4 Bash vs Node for bookcarrierctl).
- L6 (user answers, 2026-12-11): Q1 "bin/box deploy|status|logs (recomendado)"; Q2 "10 segundos (recomendado)"; Q3 "~/bookcarrier (recomendado)"; Q4 "Bash (recomendado)". Applied to requirements.md (R1.3, R2.6, R3.1, R3.3).
- L7 (user, 2026-12-11): "hay alguna manera de preparar un cliente en este feature que me permita conectarme por ssh a la carpeta del proyecto en el box de facil acceso? Es un comando repetitivo me parece el de ssh y llegar al root folder en el box" → added R3.5 `bin/box shell` (ssh -t through the `bookcarrier-box` alias, starting in ~/bookcarrier) and criterion 11. RemoteCommand in the alias rejected: it would break the deploy/status/logs commands that send their own commands through the alias.
- L8 (user, 2026-12-11): "te parece que a nivel de proyecto la implementacion en el mi box deberia ser un proyecto aparte del bookcarrier o dentro? Pensando en que alguien mas pueda usar bookcarrier en su propio sistema e infraestructura deseada" → agent recommended a hosts layer inside the repo. Answers: structure "hosts/termux/ + contrato documentado (recomendado)"; Mac files "Mover a hosts/macos/ (recomendado)" (SUPERSEDES L4 "Borrarlo del repo"); SSH alias "Sí, con default bookcarrier-box (recomendado)" (BOOKCARRIER_BOX). requirements.md rewritten: R1 host contract (hosts/README.md), R2 Termux service, R3 Termux bookcarrierctl, R4 `box` deploy/status/logs/shell, R5 host-neutral src text, R6 macOS host moved to hosts/macos/ (+ reinstall note for the moved plist/plugin), R7 docs; 13 criteria.
- L9 (user): "good, go" → requirements approved. design.md drafted (pending review): repo-relative layout kept on the box (~/bookcarrier/{dist,...,hosts/termux}); deploy stages in ~/.bookcarrier-deploy/next then swaps (keeps ~/bookcarrier.prev); runit service copied (not symlinked) by idempotent `bookcarrierctl install`; finish: 0 → `sv down .`, else sleep 10; boot script sources $PREFIX/etc/profile.d/start-services.sh (unverified on box); field-report gaps added to the guide: pnpm (`npm i -g pnpm@11`) and rsync on the box; macOS ctl resolves repo 3 levels up, tests keep assertions; Risk items 3 (macOS paths) and 5 (deploy).
- L10 (user): asked for the service flow diagram (given in chat: boot → runsvdir → runsv → run/log; finish 0 → sv down, else sleep 10; control via bookcarrierctl/box; staged deploy; sleep freezes processes), then "ok. go" → design approved. tasks.md drafted: T1 move macOS host (Risk item 3, own commit), T2 host-neutral src text, T3 runit service + boot script, T4 Termux bookcarrierctl, T5 box, T6 docs (contract, guides EN/ES, README, principles, roadmap row 8); manual checklist on the box incl. 48 h run.
