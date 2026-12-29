# Server Monitor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the nine monitor entries with one screen that names the biggest problem of a server and shows its cause, plus one table for all connected servers.

**Architecture:** Collectors turn one server answer into a `Snapshot`. A pure `judge()` turns a snapshot into findings. `MonitorPanel` owns the timing, messages and actions. The page in `webview-src/monitor` only draws.

**Tech Stack:** TypeScript, ssh2, VS Code webview (engine ^1.85.0), esbuild bundle, jest with `@swc/jest`.

**Spec:** [2026-12-29-server-monitor-design.md](../specs/2026-12-29-server-monitor-design.md)

## Global Constraints

- No server command without a user action. Watch is off by default and pauses while the tab is hidden.
- `null` means unknown and is never drawn as 0. No list is cut without a control that shows the rest.
- Every command has a client-side deadline: 10 s for a check, 8 s for disks, 60 s for a folder.
- No Sudo Mode for measuring. FTP is refused with `assertCapability`.
- Server text is inserted with `textContent` only. Status is icon, words and colour together.
- Logs go through `infoLog` and `diagLog`. No second output channel.
- Old command identifiers keep working: `sshLite.monitor`, `sshLite.quickStatus`, `sshLite.diagnoseSlowness`.
- Do not commit, push or publish: the user has not asked for it.

## Review Focus

1. A dead network disk: the rest of the screen appears in time, the disk is listed as not checked.
2. A login shell that is fish or csh, or prints a banner: the numbers are still read.
3. The connection drops during a check: old numbers are dimmed, a late answer does not replace newer ones.
4. A process name with spaces, brackets or markup: it is parsed and shown as text.
5. The tab is closed or hidden during Watch: no further command is sent.

---

### Task 1: Contract and verdict

**Files:** Create `src/services/monitor/types.ts`, `src/services/monitor/verdict.ts`, `src/services/monitor/verdict.test.ts`.

**Interfaces:** Produces `Snapshot`, `Finding`, `ToPage`, `FromPage`, and `judge(now: Snapshot, before?: Snapshot): Finding[]`, sorted by weight.

- [ ] One test per row of the spec's verdict table, at the limit and just below it.
- [ ] Tests: unknown values create no finding; no finding text contains "healthy".
- [ ] Implement, run `npx jest --no-coverage verdict`, expect PASS.

### Task 2: Collectors

**Files:** Create `src/services/monitor/collect.ts`, `unixCollector.ts`, `windowsCollector.ts`, their tests, and `fixtures/*.txt` from real servers. Modify `src/connection/SSHConnection.ts` (one public method).

**Interfaces:** Produces `SSHConnection.execWithDeadline(command, ms, signal?)`, `collect(connection, signal?): Promise<Snapshot>`.

- [ ] Tests on fixtures from Debian, Alpine and Rocky: processors, memory, process list, own processes absent.
- [ ] Tests: reused process number, name `a) R (b`, container limits, `df` with spaces in mount names, bind mounts listed once.
- [ ] Test: the disk command never answers, the snapshot still arrives with the disks unknown.
- [ ] Implement, run `npx jest --no-coverage src/services/monitor`, expect PASS.

### Task 3: Details on a click

**Files:** Create `src/services/monitor/details.ts` and its test.

**Interfaces:** Produces `scanFolder(connection, path, signal?)`, `listPorts(connection, signal?)`, `serviceLog(connection, name, signal?)`.

- [ ] Tests: folder names with spaces, quotes and new lines; unreadable folders are reported; listeners from `ss`, `netstat` and `/proc/net/tcp`; a service name that is an option is refused.
- [ ] Implement, expect PASS.

### Task 4: Panel

**Files:** Create `src/webviews/MonitorPanel.ts` (one server), `MonitorFleetPanel.ts` (all servers), `monitorPage.ts` (what both share), `MonitorPanel.test.ts`.

**Interfaces:** Produces `MonitorPanel.show(connection)`, `MonitorFleetPanel.show()`, `MonitorPanel.disposeAll()`.

- [ ] Tests: one panel per connection; Watch off by default; hidden, closed or disconnected sends nothing; one check at a time; three failures turn Watch off; a message with a value that was not sent to the page is refused; Stop and Restart do nothing without confirmation.
- [ ] Implement, expect PASS.

### Task 5: Page

**Files:** Create `webview-src/monitor/{index.html,index.ts,view.ts,styles.css,log.ts}`, `src/__tests__/webview/monitorView.test.ts`. Modify `build/build-webview.js`.

- [ ] Tests: each state of the spec's table; markup in a process name is shown as text; unknown is "unknown"; the selected row survives an update; keyboard focus survives an update.
- [ ] Port the mockup's styles, with every colour from the VS Code theme.
- [ ] `npm run compile` passes; look at each state in a browser, light, dark and narrow.

### Task 6: Replace the old monitor

**Files:** Modify `src/services/ServerMonitorService.ts` (keep the live terminal only), `src/extension.ts`, `package.json`, the tests that name the old methods, the five places with the command count.

- [ ] `sshLite.monitorAll` added: 118 commands. `quickStatus` and `diagnoseSlowness` hidden from the Command Palette.
- [ ] `sshLite.monitor` asks which user when a server has several connected.
- [ ] `npm run docs:commands`, `npm run chaos:catalog`, full `npx jest --no-coverage`: PASS.

### Task 7: Real servers

**Files:** Modify `src/integration/docker-hosts-monitor.test.ts`, `multios-monitor.test.ts`, `windows-server-tools.test.ts`. Create a chaos scenario.

- [ ] Debian, Alpine, Rocky and Windows; a busy process is found; a hung `df`; a dropped connection; a real systemd.

### Task 8: Review, documentation, pictures

- [ ] Independent review of the whole change; fix what is confirmed.
- [ ] Update `.adn/`, `docs/guide/monitor.md`, `docs/guide/diagnose.md`, `docs/FEATURES.md`, `README.md`; record the pictures again.
