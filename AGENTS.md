# SSH Lite — Lightweight VS Code SSH Extension

VS Code extension for SSH file browsing, editing, terminals, search — **without** VS Code server on remote. TypeScript, ssh2, VS Code Extension API. Deep docs in `.adn/`.

## Quick Commands

```bash
npm run compile                          # Compile TypeScript
npm run watch                            # Watch mode
npx jest --no-coverage                   # All unit tests (~1325, ~13s)
npx jest -- HostTreeProvider             # Specific file
npx jest --testPathPattern=docker        # Docker integration tests
npm run test:chaos                       # Chaos discovery (quick, 3-5 min)
npm run test:chaos:deep                  # Chaos discovery (deep, 10+ min)
npx vsce package                         # Create .vsix
npm run docs:commands                    # Regenerate docs/COMMANDS.md from package.json
```

## Commands Count — All Locations (CRITICAL)

When adding or removing a command, update the count in **all 5 places** (currently **130**):

| File | Location |
|------|----------|
| `README.md` | line ~85: `[All 130 commands]` (links under Release Notes) |
| `.adn/configuration/commands-reference.md` | line 3: `All 130 commands` |
| `.adn/flow/extension-activation.md` | line ~101: `All 130 commands` |
| `.adn/README.md` | line ~43: `All 130 commands` |
| `docs/COMMANDS.md` | **AUTO** — run `npm run docs:commands` |

Get current count: `node -e "const p=require('./package.json'); console.log(p.contributes.commands.length)"`

**Also regenerate the chaos catalog**: adding/removing a command (or editing `.adn/` flow/config docs) drifts `src/chaos/catalog/{commands,actions,flows}.json`. Run `npm run chaos:catalog` or `src/__tests__/chaos/catalogDrift.test.ts` fails. (Same for `npm run docs:commands` → `docs/COMMANDS.md`.)

## Version Bump — All Locations (CRITICAL)

When bumping the version (e.g. "update to 0.8.0"), change **in this order**:

| Step | File | What |
|------|------|------|
| 1 | `package.json` line 5 | `"version": "X.X.X"` |
| 2 | `docs/images/*` | Retake with `docs/screenshots/capture.sh` when the interface changed. The README has no badges: the Marketplace page shows version, installs and rating itself. |
| 3 | run `npm run docs:commands` | auto-updates `docs/COMMANDS.md` |
| 4 | `README.md` Release Notes | prepend new `**X.X.X** —` section, then **trim the section to keep only the last 2 versions** — older entries already live in `.adn/CHANGELOG.md` via the `[Full changelog]` link |
| 5 | `.adn/CHANGELOG.md` | prepend new `## vX.X.X —` section (this is the full archive — never trim) |
| 6 | both stores | Publish to the Visual Studio Marketplace **and** Open VSX together: GitHub **Actions > Release > Run workflow** (`.github/workflows/release.yml`). Setup and manual way: `.adn/growth/release-channels.md` |

**Why trim README**: the Marketplace listing renders README. A long, accreting Release Notes section pushes donate / license / features below the fold and makes the page look stale. Keep README = last 2 versions + `[Full changelog]` link; keep `.adn/CHANGELOG.md` = full history.

`package-lock.json` and `docs/superpowers/specs/` are **never** touched manually.

## Documentation Auto-Update (CRITICAL)

`docs/COMMANDS.md` is **auto-generated** from `package.json contributes.commands`. A Codex hook regenerates it automatically whenever `package.json` is saved.

**Manual regeneration:** `npm run docs:commands`

**When you must run it manually:**
- After adding, renaming, or removing a command in `package.json`
- After changing command titles, categories, or keybindings
- After any change to `contributes.menus` or `contributes.keybindings`

Codex hooks at `.codex/hooks.json` and the Claude Code hook at `.claude/settings.json` regenerate this documentation after matching edits. Other assistants must run `npm run docs:commands` before committing.

## Project Structure

```
src/
  extension.ts          # Entry, commands, wiring        types.ts              # Core interfaces
  connection/           # ConnectionManager, SSHConnection (SSH/SFTP ops)
  services/             # FileService, HostService, CredentialService, TerminalService,
                        # PortForwardService, AuditService, ActivityService, ServerMonitorService,
                        # CommandGuard, FolderHistoryService, ProgressiveDownloadManager, PriorityQueueService,
                        # RemoteClipboardService (SSH copy/cut/paste state),
                        # SnippetService, SshKeyService, SystemToolsService, RemoteDiffService (SSH Tools suite)
  commands/             # SSH Tools command handlers: processAndService, envAndCron, snippet,
                        # batchAndScript, key, diff (registered via registerSshToolsCommands())
  providers/            # HostTreeProvider, FileTreeProvider, FileDecorationProvider,
                        # ActivityTreeProvider, PortForwardTreeProvider
  webviews/             # SearchPanel (cross-server search), SupportViewProvider (promo/links WebviewView), DonatePanel (Bánh Mì donate webview), ConnectionImportPanel (import review UI, issue #11),
                        # MonitorPanel + MonitorFleetPanel (server monitor; measuring and verdict in services/monitor/)
  donate/               # donateInfo.ts — single source of truth for donate data (README mirrors it; donateInfo.test.ts enforces sync)
.adn/                   # Deep documentation (project DNA)
```

## LITE Principles (CRITICAL)

**LITE = Lightweight, Intentional, Transparent, Efficient. Never sacrifice data correctness.**

- No auto server commands → user-triggered only
- No polling by default → opt-in, default OFF
- No preloading → lazy-load on demand
- Cache aggressively, reuse single connection, debounce 300ms+
- True data, no missing → wait for all results, never truncate/filter/lose data
- Backward compat: no breaking changes to connection configs / host settings / keybindings without a migration path; opt-in over opt-out; trace all callers before removing a function

## AI Behavior

0. **Session start**: Skim `.adn/lessons.md` for lessons relevant to the task. The `prompt-context-injector` hook also surfaces matching lesson entries automatically, so a full read up front is not required.
1. **Plan first, code later.** Wrong mid-way? Stop, re-plan from scratch. When a conclusion turns out wrong, discard it AND every assumption it rested on, then rebuild from first evidence. Patching on top of a broken premise compounds the error.
2. **Sub-agents first (no permission needed).** Dispatch a sub-agent for ANY task that can be separated — research, code exploration, file reads, parallel analysis, code review, Docker/test runs. Do NOT ask the user before dispatching; announce with a one-line notification at the top of the response (e.g. "Dispatching sub-agent: read ssh2 event docs"). Sub-agents may spawn their own sub-agents recursively; avoid going beyond 3 levels deep (main - level 1 - level 2) unless clearly necessary. Goal: keep main context clean, prevent context compaction.
3. **Self-improvement loop.** Record lessons to `.adn/lessons.md`
4. **Prove it works.** Run tests, check logs — not done until verified
5. **Self-fix bugs.** Check logs, find root cause, fix it
6. **Repro on a real local SSH server (docker), not mocks**, whenever a bug touches ssh2 / sftp / event-loop / large-file paths. Start with `docker compose -f test-docker/docker-compose.yml up -d web`. Mocks confirm code shape, not crash behaviour under real crypto load.
7. **Codex will review your output once you are done** — self-verify rigorously before reporting complete
8. **Auto code-review before claiming done.** After any TypeScript + test change set, dispatch the `superpowers:requesting-code-review` skill before reporting complete. Catches async/Promise issues, missing guards, untested edge cases before commit.
9. **Auto-document after every prompt.** After every response, scan all data that entered context (user message, tool results, error output, file contents): does anything here have generalizable value for future work? If yes, add it to `.adn/lessons.md` (tactical one-offs) or `AGENTS.md` (reusable patterns) in the SAME response. No confirmation needed, no waiting for the user to ask.
10. **Read ALL related files before forming a plan.** For any change touching ssh2, WebView, extension activation, or tree providers: read the file, its callers, related providers/services, and any `.adn/` doc covering the area. Stopping early to save tokens is the failure mode, not the cost of reading. "I thought I knew the API" is not an excuse.
11. **Subagent-Driven Development plan headings:** plans executed with `superpowers:subagent-driven-development` must keep headings in the form `### Task N: ...`. The `task-brief` script parses that exact prefix; translate the task title after the colon, not the prefix.

## Code Quality & Performance

- Efficient algorithms/data structures; avoid unnecessary iterations/allocations/async overhead
- Safety guards on `while` loops (parent===p break, max iteration); prefer lazy eval; cache I/O
- Remove unused code; use `log()` for output channel; don't log in loops
- `normalizeLocalPath()` for all local file path Map lookups
- `CommandGuard` for significant SSH operations
- Wrap the text of every non-modal notification and progress message that holds a name or an error from a server, an imported file or a dropped address in `unlinked()` (`src/utils/notificationText.ts`): VS Code turns `[text](command:...)` in it into a link that runs the command.
- Stable tree item `id` (never include dynamic state)
- Build composite runtime keys and tree identifiers with nested maps or structured encoding. Never concatenate backward-compatible identifiers with a delimiter; Internet Protocol version 6 hosts and legacy identifiers may already contain that delimiter.
- A cached tree snapshot that depends on another service must subscribe to that service's authoritative change event, invalidate once per change, and dispose the subscription with the provider.

## Codebase Memory (codebase-memory-mcp)

- Use graph tools first for structural queries (find function, trace callers, architecture). Fall back to Grep/Glob/Read only if graph returns 0 results
- Always use forward slashes in `repo_path`. Backslashes silently fail

## Tree Inline Icon Order (CRITICAL)

**Rule**: An icon that appears on multiple `viewItem` rows MUST occupy the same `inline@N` slot on every row it appears on. "Same relative slot" is not enough — visual position must match across rows. When a row lacks one of the canonical icons, leave that slot empty rather than re-numbering downstream icons.

**Canonical inline slots for `sshLite.fileExplorer` rows** (search/filter first, then row-specific actions):

| Slot | Connection | Folder | File |
|------|------------|--------|------|
| `inline@1` | `searchInScope` | `searchInScope` | `searchInScope` |
| `inline@2` | `filterFileNames` / `clearFilenameFilter` | `filterFileNames` / `clearFilenameFilter` | `openFile` |
| `inline@3` | `disconnect` | `openTerminalHere` | `openTerminalHere` |
| `inline@4` | `openTerminal` | `refreshItem` | `refreshItem` |
| `inline@5` | `monitor` | — | — |

**Audit**: when adding/moving a `view/item/context` entry in `package.json`, grep for every `when` clause that targets the same command and confirm `group: inline@N` matches the canonical table above. Two entries with the same `inline@N` on the same viewItem is a collision — pick a new slot, don't double-stack.

## Testing

- Run `npx jest --no-coverage` before committing; add tests for new functionality
- **Test observable behavior, not method identity**: comparing two method references only proves they are different functions. To prove semantic boundaries such as clear-versus-cancel, invoke the public operation and assert user-visible state plus callbacks or side effects.
- **Bug-fix regression policy (CRITICAL)**: every bug fix ships with tests that would have caught it, at every level the bug can live: **unit** (the pure logic — e.g. `connectionPrefix.test.ts`), **integration/docker** (real SSH server — add to `src/integration/docker-ssh-*.test.ts` + the `testMatch` list in `jest.docker.config.js`), and a **chaos** scenario when the bug touches connection/file/event-loop paths. Seed a real repro on the docker server (`docker compose -f test-docker/docker-compose.yml up -d web`, then `docker exec` to create fixtures) and prove the fix end-to-end, not just with mocks. Name the test after the issue (e.g. `docker-ssh-collision.test.ts`, "issue #6"). Goal: the same bug can never silently return.
- Shared mocks: `src/__mocks__/testHelpers.ts`; reset singletons: `(Service as any)._instance = undefined`
- **Transpiler**: `@swc/jest` (not `ts-jest`) — 3-5x faster
- **Mock hoisting**: `@swc/jest` does NOT hoist `const`/`let` into `jest.mock()` factories. Use `var` for mock variables, **getters** for properties referencing them. Singleton mock instances via `mockReturnValue`, NOT `mockImplementation(() => ({...}))`

## Documentation (.adn/)

Keep `.adn/` in sync with code changes. Mapping:

- **Service/command/type change** → `architecture/overview.md`, `project-structure.md`, `types-reference.md`
- **Command/contextValue change** → `configuration/commands-reference.md`
- **Settings change** → `configuration/settings-reference.md`
- **Connection/file ops/search/terminal/port/activity** → matching `features/*.md`, `flow/*.md`
- **Tree provider/decoration** → `features/tree-providers.md`
- **Anything a user sees or clicks** → the page in `docs/guide/` (index: `docs/FEATURES.md`, one row per task, no images there). Record its GIF again with `docs/screenshots/capture.sh <scene>`; scenes are in `docs/screenshots/guide/guide.js`
- **Test/chaos change** → `testing/testing-strategy.md`, `testing/chaos-testing.md`
- **New major concept** → create new `.adn/` file, update `.adn/README.md`

**Growth playbooks**: `.adn/growth/playbooks.md` (recipes), `coding-conventions.md` (patterns), `self-maintenance.md` (checklist)

**Workflow**: Read playbook → follow conventions → run checklist (`compile` 0 errors, `jest` all pass, update `.adn/`) → if new concept, create `.adn/` file

## Chaos Testing

- **Weekly**: run `test:chaos:deep`, read `logs/chaos-results.jsonl`, follow `.adn/testing/chaos-testing.md` checklist
- **After logic changes**: run `test:chaos`, add scenarios for `coverage.methods_uncovered`
- **"Run chaos tests" means BOTH suites**: `npm run test:chaos:deep` AND `npm run test:windows-client` (added in v0.7.6 to cover Windows-client → Linux-server gaps that CI's Linux→Linux pass misses: drive-letter casing, CRLF, ssh-keygen.exe shell-out, Windows TCP stack). Treat any failure in either as part of the same report. The two suites share the multi-OS stack on ports 2210–2214

## Git Workflow

- **Solo project** — commit directly to `master`. No feature branches, no PRs, no worktree isolation. The `superpowers:using-git-worktrees` and similar branch-ceremony skills are overridden for this repo. Do NOT skip hooks, signing, or other safety mechanisms — only the branch ceremony.

## Webview / UI & Visual Design Skills (CRITICAL)

The repo vendors two Anthropic design skills under `.agents/skills/` so any compatible assistant or teammate can use them without a marketplace plugin. **Invoke them when relevant - do not hand-roll webview look-and-feel:**

| Skill | Invoke when | Scope in this repo |
|------|-------------|--------------------|
| `frontend-design` | Building or reshaping ANY webview UI | The 5 webviews: Search (`src/webviews/SearchPanel.ts` + `webview-src/search/`), Support / NPC (`SupportViewProvider.ts` + `webview-src/support/`), Connection Import (`ConnectionImportPanel.ts`), Donate (`DonatePanel.ts`), Server Monitor (`MonitorPanel.ts`, `MonitorFleetPanel.ts` + `webview-src/monitor/`) |
| `canvas-design` | Crafting static visual art / picking type | The pixel-art **NPC** coder mascot, marketplace/store screenshots, donate-page art, icons. Bundles a pixel/display font library (Pixelify Sans, Silkscreen, ...) under `.agents/skills/canvas-design/canvas-fonts/` |

- `frontend-design` outputs working HTML/CSS/JS; `canvas-design` outputs static PNG/PDF art (NOT web UI, NOT the HTML5 `<canvas>` API) - use it for art direction and as a font source, then port the look into the webview code.
- Both auto-trigger from their `description`; the `.adn/lessons.md` "Design skills" entry reinforces the trigger for prompts that name a specific panel.
- `.agents/**` is in `.vscodeignore`, so the vendored fonts never ship in the published `.vsix`.
- Provenance + re-sync steps: `.agents/skills/porting-ai-docs/references/catalog.md` ("Design skills" section). Upstream is `anthropics/skills`.

## Marketing & README Guidelines

README must lead with **GUI/click-driven value**, not just feature lists:
- Show what the user clicks vs. what they would otherwise type (`vi`, `systemctl`, `crontab -e`, `ps aux`)
- Screenshots of actual UI features come before architecture descriptions
- Value prop = "do it with a click" rather than "supports X feature"

## Diagnostic Logging Policy (CRITICAL)

Pervasive logging in every new code path — entry, exit, state transitions, error branches, decision points. Use `src/utils/diagnosticLog.ts`:

- `infoLog(scope, event, payload)` — always-on, for state transitions that matter on default installs (mount, unmount, view switch, error, batch boundaries)
- `diagLog(scope, event, payload)` — gated by `sshLite.diagnosticLogging` setting, for hot/loop paths; costless when off
- `scope`: stable kebab-case (`'search-renderer'`, `'result-store'`). `event`: verb-noun (`'append'`, `'view-switch'`). `payload`: object, never a formatted string (`fmtData` truncates fields to 200 chars)
- All logs land in the single **SSH Lite** Output channel (created in `extension.ts`). No second channel, no `console.log`, no DevTools-only logging — one collection point so users reporting issues do: enable diag → reproduce → View → Output → SSH Lite → copy
- Webview code posts `{type:'log', level, scope, event, payload}` back to the extension, which forwards via `infoLog`/`diagLog`. Webview logs MUST reach the same channel
- "Don't log in loops" still applies — for hot per-iteration paths, gate behind `diagLog` (not `infoLog`) and consider sampling

## AI Assistant Infrastructure

`AGENTS.md` is the canonical instruction file for every assistant. The committed AI assistant compatibility contract is `docs/AI-COMPATIBILITY.md`; run `powershell -NoProfile -File scripts/verify-ai-infra.ps1` after changing this infrastructure.

- `.agents/skills/` contains the portable, repository-shared skills, including `porting-ai-docs`, documentation discipline, writing, and design skills.
- `.codex/` contains verified Codex hook configuration and Node.js adapters. Trust its command hooks with `/hooks` after cloning.
- `CLAUDE.md` imports this file. `.claude/` contains Claude Code-native settings, hooks, and skill copies.
- To bring more infrastructure over from another repo, invoke the `porting-ai-docs` skill and update the compatibility map.

## AI Doc Auto-Sync (CRITICAL)

**End state: every AI doc related to this repo lives in this repo's committable tree.** Local-only paths, auto-memory, vendor folders, credentials, and session storage are not shareable — teammates, continuous integration, and other assistants never see them.

Canonical home rule: the **single source of truth** for any project-related AI doc is the committed file here (this `AGENTS.md`, `.adn/`, `docs/`, `reference/`, or `lessons.md`). Local copies are at most one-line pointers back to the committed file.

Triggers (apply all):

1. **Session start**: if the active assistant has a local project-memory directory, scan it for any shareable item not yet in this repo. Propose migration before starting other work
2. **On read/recall**: when a local AI doc is loaded into context, mirror anything shareable into project docs in the same response
3. **On write**: after updating any local AI doc, mirror the change into the relevant project doc in the same response
4. **On project-doc edit**: when adding to this `AGENTS.md` or `.adn/`, shrink the now-duplicate local memory to a one-line pointer to prevent drift

Classification when migrating:

- **Shareable** (conventions, workflows, ticket registry, infrastructure references, reusable lessons) → mirror to this repo, shrink local copy to a pointer
- **Personal** (per-user keyboard quirks, machine paths, shell aliases) → stay local, annotate `// LOCAL-ONLY: <reason>`
- **Credential-bearing** → split: usage/pattern → repo (token redacted to `<token>` placeholder + note that the credential remains in the assistant's local secure store); the actual token stays local-only

Do NOT keep a memory file local just because it has been local for a while. The local/repo split must be defensible by classification, not habit.

Full changelog: `.adn/CHANGELOG.md`
