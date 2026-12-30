# Testing Strategy

**~1127 tests across 32+ suites.**

## Testing Policy (MANDATORY)

Every code change must check/write/update ALL applicable test types:
- **Unit**: Every new/changed method
- **Integration**: Every cross-service flow change
- **E2E**: Every command/feature change
- **UI**: Every webview/tree provider change

Coverage target: 95%+ on new/changed code.

## Test Categories

| Category | Location | Runner |
|----------|----------|--------|
| Unit | `src/**/*.test.ts` | `npx jest --no-coverage` |
| Manifest | `src/__tests__/manifest/*.test.ts` | `npx jest --no-coverage` |
| Docker Integration | `src/integration/docker-ssh.test.ts` | `npx jest --testPathPattern=docker` |
| Multi-OS | `src/integration/multios-*.test.ts` | `npx jest --testPathPattern=multios` |
| Multi-Server | `src/integration/multi-server.test.ts` | `npx jest --testPathPattern=multi-server` |
| Cross-service | `src/integration/port-forward-persistence.test.ts` | `npx jest --no-coverage` |

**Manifest regression net**: when a bug lives in a `package.json` constant that VS Code reads at install/activation time (not reproducible on a docker SSH server), assert the shipped manifest value directly. Example: `src/__tests__/manifest/extensionKind.test.ts` reads `package.json` and asserts `extensionKind` deep-equals `["ui"]` — the net for the v1.0.5 "host list empty inside a Remote-SSH window" regression (`.adn/lessons.md` "2026-06-22"). Behavioural tests that *mock* `extensionKind` cannot catch the manifest value drifting; assert the constant itself.

### Native tree interface regression gate

`src/__tests__/ui-manifest-contract.test.ts` verifies every shipped command icon against base Codicons supported by the minimum Visual Studio Code 1.85.2 version, including the full 117-command manifest rather than only recent icon edits. The manifest uses 66 command icon identifiers; the 67-item base support fixture adds `sync` solely to test the valid `~spin` modifier grammar. Only `$(base)` and `$(base~spin)` are valid. `src/__tests__/ftp-menu-gating.test.ts` checks File Explorer inline-slot collisions and preserves canonical shared slots: search `inline@1`, filename filter `inline@2`, terminal `inline@3`, refresh `inline@4`. Context-menu overflow groups such as `1_actions@N` are intentionally excluded because they do not render inline icons.

## Mock Architecture

- **VS Code mock**: `src/__mocks__/vscode.ts` — mocks `window`, `workspace`, `EventEmitter`, `Uri`, `commands`. Configured via `moduleNameMapper: { '^vscode$': '<rootDir>/src/__mocks__/vscode.ts' }`
- **Test helpers**: `src/__mocks__/testHelpers.ts` — `createMockHostConfig()`, `createMockRemoteFile()`, `createMockCredential()`, `createMockConnection()`

## Test Patterns

**Singleton reset** (critical for isolation):
```typescript
beforeEach(() => {
  (ServiceName as any)._instance = undefined;
});
```

**Unit test structure**: Arrange (mock) → Act (call) → Assert. Use `createMockConnection()` for SSH mocks.

**Event emitters**: Subscribe with `jest.fn()`, trigger action, assert handler called with expected data.

**Debounced ops**: `jest.useFakeTimers()` → queue actions → `jest.advanceTimersByTime(delay)` → flush microtasks → assert single call.

**Tree providers**: Mock service `getInstance()` via `jest.spyOn`, call `getChildren()`, assert item types and `contextValue`.

## Docker Integration Tests

Alpine-based SSH servers built from `test-docker/Dockerfile.sshd`. Setup: `docker compose -f test-docker/docker-compose.yml up -d web api db`, then run tests. Credentials: `testuser`/`testpass` (web+api) and `admin`/`adminpass` (db); ports 2201/2202/2203. The compose project is named `hybr8-prod`, so the containers appear as a production fleet (`hybr8-prod-web-01` / `-api-01` / `-db-01`) rather than `test-docker_*`.

Tests: real SSH connection, SFTP upload/download, cross-server grep search, cancellation, permissions, large files.

### Drag-and-drop move over FTP (issue #18)

`src/integration/docker-ftp-dnd-move.test.ts` drives the real `FileTreeProvider.handleDrag` → `handleDrop` path against the FTP servers of the main compose file (vsftpd 2207, pure-ftpd 2208) plus sshd 2201: a file and a folder moved between two sites on the same FTP account (the reporter's layout), a name conflict that keeps both files, FTP → SSH, SSH → FTP folder, vsftpd → pure-ftpd, and a pure-ftpd same-server move that must either move or leave the source intact and show an error. `docker-ssh-dnd-move.test.ts` covers the same feature over SSH only.

`src/integration/docker-move-edge-cases.test.ts` covers the harder layouts for issues #14 and #18 through the same drag path and the real `sshLite.pasteRemoteItem` command: another filesystem, open files, dotted folder names, folders that cannot be listed, a drop on the connection row, cut + paste in place, edits saved just before and during a move, simultaneous moves, the upload question, and trees that cannot be fully removed.

`src/integration/docker-move-network-cut.test.ts` moves files through Toxiproxy while the link is slow, stalls or is cut. `src/integration/docker-move-random.test.ts` makes random moves, renames and saves across two filesystems, two SSH servers and a File Transfer Protocol (FTP) server, then checks that no file or edit is lost, left behind or duplicated. Repeat a failure with `MOVE_SEED=<seed>`; run more with `MOVE_ROUNDS=<n>`.

### Hosts panel suites (2026-12 sweep)

`src/integration/docker-hosts-<area>.test.ts` run the real commands and services behind each button of the Hosts panel:

| Area | Covers |
|---|---|
| `crud` | add, edit, remove, import and export of hosts, then a real login with the result |
| `connection` | logins, rejected passwords, double click, Disconnect at every stage, lost and frozen links, cut commands |
| `files` | temporary files, private backups, one account against another, restore, Sudo Mode |
| `terminal` | Open Terminal Here, with hostile folder names |
| `tools` | processes, services, crontab, environment, snippets, scripts, keys |
| `search` | the same searches on every server, compared with an answer computed separately |

Special servers that no container offers (one-time codes, one session per connection, no exit status) are built with the ssh2 server class in `SSHConnection.login.test.ts`.

### Lab: many servers behind jump hosts and proxies

`test-docker/docker-compose.roadmap.yml` (project `sshlite-roadmap`, ports 23001 to 23030 on this computer only): 8 Linux distributions (Alpine without extras, Debian, Ubuntu, Rocky, Fedora, openSUSE, Arch, Amazon), 3 jump hosts, 3 servers without a port of their own (two of them have the same name behind different jump hosts), SOCKS5 and HTTP proxies with and without a login, and an FTP server.

```bash
docker compose -f test-docker/docker-compose.roadmap.yml up -d --build
npm run test:lab                       # everything, one suite after another
npx jest --config jest.lab.config.js --runInBand lab-routes
```

| Suite | Covers |
|---|---|
| `lab-servers` | The lab itself: every login, tool and proxy |
| `lab-routes` | Jump hosts, chains, proxies, proxy command, `Include`, `known_hosts`, lost connections |
| `lab-forward` | `-L`, `-R`, `-D` on every distribution and through routes |
| `lab-files-*` | Upload, permissions, follow log, archives, tree |
| `lab-groups`, `lab-import` | Group commands and imported connections. The 9 tests that read PuTTY sessions with the real `reg.exe` write a temporary key `HKCU\Software\SSHLiteTest-...` and delete it; they only run on Windows with `SSHLITE_TEST_REGISTRY=1` |
| `lab-together` | Features combined, through the commands of the extension |
| `lab-mixed` | Transfers, searches, commands and forwards at the same time on five routes, and `GatewayPorts` |

`lab-routes` stops and starts jump hosts, so do not run it at the same time as a suite that uses them. Containers of a single test (`throwAway()`) need a port of their own, because suites can run side by side.

### Isolation from the developer's computer

Every Jest configuration loads `scripts/test-isolation.js` before anything else. It gives the run its own home and temporary folders, and loads `scripts/test-network-guard.js`, which refuses connections to any address that is not local. That script also gives each Jest worker its own temporary folder, because one test file may clear it while another one uses it. Without it a test reads the real `~/.ssh/config` and writes the real `~/.ssh-lite`. `src/__tests__/testIsolation.test.ts` checks every configuration.

### Old-feature regression files (2026-11 sweep)

These files exercise long-shipped features on the real servers; tests titled "issue regression" failed on the pre-fix code:

- `docker-ssh-terminal-close.test.ts`: closing a VS Code terminal closes the SSH channel (counts `/dev/pts` on the api server; 5 open/close cycles with 2 slots).
- `docker-ssh-save-backup.test.ts`: save-with-backup, backup listing (quoted names, exact-match filter, same-name files in other folders), delete-with-backup abort, directory backups of a `-dash` folder, symlink delete.
- `docker-ssh-copy-transfer.test.ts`: same-host copy, copy-into-itself refusal, copy-name collisions, upload of `a%20b.txt`, folder download with symlinks (skipped and reported, never aborts).
- `docker-ssh-root-cron-service.test.ts`: sudo kill and service actions for a password-sudo user without "Sudo All" (prompt then retry), crontab editing as root.
- `docker-ssh-script-portforward.test.ts`: batch scripts (exit code, stderr, CRLF) and port forwards. It starts its own `sshlite-it-pf` container on 127.0.0.1:2296 with `AllowTcpForwarding yes` (Alpine ships `no`) and removes it afterwards.

### Search screen (2026-12)

- `docker-ssh-search-panel.test.ts`: the panel with real connections (many folders, exact limit, cancel, unreachable server, connections in use).
- `docker-ssh-search-names.test.ts` (search tools suite, below): patterns, odd file names and regular expressions on GNU, ripgrep and BusyBox servers.
- `docker-ssh-search-live.test.ts` (search tools suite): the first row arrives while the server still reads, several processes read at once, a cancel ends them.
- `docker-ssh-search-click.test.ts`: a file opened while searches run arrives whole.
- `docker-ssh-search-editor.test.ts`: opening a result, the selection, files that are not UTF-8.
- Unit: `searchMatch.test.ts` (where the match is in a line), `search-commands.test.ts` (commands and shortcuts), `SearchPanel*.test.ts`.

The end-to-end suite (`npm run test:e2e`, `test/e2e/`) now owns its container through `test/e2e/globalSetup.ts` (up, then wait for a real login on 2222) and `globalTeardown.ts` (`down --volumes --remove-orphans`), so it can no longer skip silently when the container is down.

Teardown runs `docker compose down --volumes` (`globalTeardown.ts` adds `--remove-orphans`; `globalTeardown.multios.ts` does not, because `docker-compose.ci.yml` shares its `test-docker` project), so fixtures and anonymous volumes never survive a run. The multi-OS globalSetup allows 30 minutes for `up --build`: a cold build of all five distro images behind a VPN measured 21 minutes (cached rebuilds take seconds). Pre-build with `docker compose -f test-docker/docker-compose.multios.yml build` to keep the test run short.

vsftpd (2207) runs in the foreground through a compose `command` (`vsftpd /etc/vsftpd/vsftpd.conf -obackground=NO ...`, config file first): the image's own start script sometimes lost track of the daemonized process and the container exited 0 a few seconds after start. `globalSetup.ts` waits for the `220` greeting on 2207 (restarts the container once, then fails with its logs). pure-ftpd (2208) is left to `connectWithRetry` because it refuses connections for 30-90 s while it generates TLS material.

### Native search tools suite (isolated)

`docker-ssh-search-tools.test.ts`, `docker-ssh-search-names.test.ts` and `docker-ssh-search-live.test.ts` run against THREE dedicated servers in a SEPARATE compose file (`test-docker/docker-compose.search-tools.yml`, project `sshlite-search-tools`) so a build error there can never break the main docker suite:

- **`search-tools` (port 2207)** — `Dockerfile.search-tools`: ripgrep + fd + plocate + GNU userland. Exercises the rg/fd fast paths and the **results-parity** assertions (`nativeTools:'auto'` vs `'off'` must return identical sorted result sets across hidden / gitignored / excluded-dir / spaced-name / binary fixtures, for content + filename + worker-pool-file-list searches).
- **`search-busybox` (port 2208)** — `Dockerfile.busybox`: busybox-only userland (NO GNU grep/findutils). The regression net for the busybox `grep --include` silent-0-results bug: `'auto'` detects the non-GNU grep and uses the find|xargs path (returns results); `'off'` reproduces the bug (empty).
- **`search-gnu` (port 2217)** — `Dockerfile.debian`: GNU grep and findutils only, the tools of most servers.

Run with `npm run test:docker:search-tools` (needs Docker Desktop). Isolated globalSetup/teardown (`globalSetup.search-tools.ts`) build + wait on 2207, 2208 and 2217 only. Unit coverage (no Docker) lives in `src/connection/searchCommandBuilder.test.ts` (every flag combo, escaping, strategy matrix, probe parsing, fallback predicate) + the "native search tool detection + runtime fallback" block in `SSHConnection.test.ts`.

### Server identities (hostnames)

The three basic servers carry production-style hostnames, asserted in `docker-ssh.test.ts` and configured in `src/chaos/ChaosConfig.ts` + `ContainerHealthMonitor.ts` + `globalSetup.chaos.ts` / `globalTeardown.chaos.ts`. The compose **service key**, **`container_name`**, and **`hostname`** all match (see table). Change them together if renaming — the basic `globalSetup.ts` drives the file by port and `down`, but the chaos suite keys off `container_name`:

| Service | container_name / hostname | Port | User | Build flavor |
|---------|---------------------------|------|------|--------------|
| `web` | `hybr8-prod-web-01` | 2201 | testuser | `prod-web` |
| `api` | `hybr8-prod-api-01` | 2202 | testuser | `prod-api` |
| `db` | `hybr8-prod-db-01` | 2203 | admin | `prod-db` |

### Seeded file tree (`test-docker/seed-showcase.sh`)

Every server built from `Dockerfile.sshd` is seeded at build time with a rich, diverse tree under `/home/testuser` so all SSH Lite features (browse, filter, search, preview, large-file download, symlinks, permissions, terminal prompt) exercise real content. The seed is **additive** — it never removes the minimal legacy fixtures (`projects/src/app.ts`, `projects/package.json`, `projects/src/todo.ts`, `logs/app.log`, `big/huge.log`, `admin/configs/*.conf`) that the assertions above depend on.

The `SERVER_FLAVOR` build arg (`prod-web` | `prod-api` | `prod-db`, default `prod-db`) decorates `workspace/` with a distinct top-level project per server. `seed-showcase.sh` adds: `showcase/` (code in ~15 languages, every config format, docs incl. a valid PDF, data/logs, real PNG/GIF/SVG images, tar.gz/gz/zip archives, a 5-level-deep tree, 40 files for filter/search demos, tricky filenames with spaces/unicode/no-extension, binaries, read-only + executable files, a 30 MB + 10 MB large file, file/dir/broken symlinks) plus hidden dotfiles and a colored production-style shell prompt (`.bashrc`).

### Slow / laggy servers (timing-bug repro)

`test-docker/docker-compose.yml` also carries two deliberately impaired SSH servers for reproducing timing-sensitive bugs (high ping, jitter, loss, periodic disconnect). Full docs: `test-docker/SLOW-SERVERS.md`.

| Approach | Service(s) | Port | Mechanism |
|----------|------------|------|-----------|
| In-container `tc`/netem | `slow` | 2205 | Linux netem on `eth0` + blackout loop (env-tunable) |
| Toxiproxy sidecar | `toxiproxy` + `slow-backend` | 2206 (API 8474) | runtime "toxics" via HTTP API |

**netem only works on a kernel with `sch_netem`** — Docker Desktop's WSL2 kernel lacks it (`tc` errors with "qdisc kind is unknown" even with `NET_ADMIN`), so on Windows/macOS use the Toxiproxy server (2206). `src/integration/docker-ssh-reveal.test.ts` (issue #7) exercises `revealFile()`/`getParent()` against the laggy Toxiproxy link, seeding a latency toxic via the API in `beforeAll`.

### Windows server suite

`src/integration/macos-server-search.test.ts` runs the search against the sshd of a real Mac, with the tools of macOS and again with ripgrep and fd. No container can stand in for it: it found that Spotlight returned nothing. Start it by hand: GitHub > Actions > macOS search > Run workflow.

`npm run test:windows-server` (Windows only) runs `src/integration/windows-server*.test.ts` against a real OpenSSH for Windows on 127.0.0.1: base, files, search, system tools, and `windows-server-roadmap*` for archives, uploads, Follow Log, forwards, jump host and groups. It takes about 30 minutes, one file after the other, and is not part of `npx jest`. Several runs can go at once, each has its own port and folder; the system tools run alone, because they compare CPU use and a busy computer makes them fail. Setup, limits and what it does not cover: [`../features/windows-servers.md`](../features/windows-servers.md).

### Server monitor suite

`src/services/monitor/localMachine.test.ts` is part of the unit suite. It measures the computer that runs the tests, through its own shell and without SSH, so GitHub checks the monitor on a real macOS, Linux and Windows with each push.

`npm run test:docker:monitor` starts three small servers of its own (`test-docker/docker-compose.monitor.yml`, ports 2221-2223): one with real systemd and a failed service, one with a processor and memory limit, one with BusyBox. `src/integration/docker-monitor.test.ts` puts load, a full disk and hostile names on them and compares the monitor with an answer computed separately. `SSHLITE_KEEP_SERVERS=1` leaves the servers running between two runs.

`npm run test:docker:monitor-vm` starts a small virtual machine in a container (`test-docker/docker-compose.monitor-vm.yml`, ports 2241-2244), because the kernel of Docker Desktop has no ZFS, no Open vSwitch and no control groups version 1. It needs `/dev/kvm`. The first run builds the image (about 470 MB); later runs take about a minute. `src/integration/docker-monitor-vm.test.ts` compares the monitor with what the machine itself reports.

## Multi-OS Tests

5 containers: Alpine, Ubuntu 22.04, Debian 12, Fedora 39, Rocky 9. Test files: `multios-auth`, `multios-connection`, `multios-fileops`, `multios-monitor`, `multios-commandguard`, `multios-helpers`.

## Real VS Code Uninstall Test

`npm run test:vscode-uninstall` (Linux, Docker) and `node scripts/test-vscode-uninstall.js --windows` (portable VS Code on the Windows host) install the packaged VSIX into a real VS Code, uninstall it, and check that VS Code ran `vscode:uninstall` (hooks + staged files removed, reinstall resets hook auto-setup). Self-contained fixtures, full teardown. See [`vscode-uninstall-e2e.md`](vscode-uninstall-e2e.md).

## Jest Configuration

Main config excludes Docker/Multi-OS/Chaos tests. Separate configs (`jest.chaos.config.js`, etc.) include their specific paths. See `jest.config.js` for details.

## Chaos Bug Discovery

See `.adn/testing/chaos-testing.md` for full documentation.

```bash
npm run test:chaos          # Quick (3-5 min, 8 servers)
npm run test:chaos:deep     # Deep (10+ min, 8 servers)
```

Discovers: invariant violations, output anomalies, resource leaks, OS-specific bugs, race conditions, error handling gaps. Files in `src/chaos/`.

## Per-Function Test Matrix: Port Forward Persistence

### PortForwardService

| Function | Unit | Integration | E2E |
|----------|------|-------------|-----|
| `getInstance()` | [x] singleton | — | — |
| `initialize(context)` | [x] load/empty globalState and normal dispose/reactivate lifecycle | [x] cross-instance persistence | [ ] real context |
| `forwardPort(conn, local, host, remote)` | [x] success/fail/save/tree | [x] tree+rule reflect | [ ] real tunnel |
| `stopForward(forward)` | [x] stop/remove/warn/error/keepRule | — | [ ] real stop |
| `deactivateAllForwardsForConnection(id)` | [x] stop all/noop/keepRules | [x] tree 0 active, rules persist | [ ] real disconnect |
| `restoreForwardsForConnection(conn)` | [x] restore/multi/partial/empty/failure reason/clear on success/runtime-only state/collision-safe host-rule identity | [x] full lifecycle, multi-server, failed row remains visible | [ ] real reconnect |
| `saveRule(hostId, ...)` | [x] save/dedup/different/return | [x] survives restart | — |
| `deleteSavedRule(hostId, ruleId)` | [x] delete/refresh/cleanup/clear restore failure | [x] not restored | — |
| `activateSavedForward(hostId, ruleId)` | [x] activate/warn noRule/warn noConn/clear restore failure | [x] manual activate, no-conn warning | — |
| `getSavedRules(hostId)` | [x] return/empty | — | — |
| `getHostIdsWithSavedRules()` | [x] returns all | — | — |
| `getRestoreFailure(hostId, ruleId)` | [x] failed restore reason/success clear/delete clear/dispose clear/new-instance empty/Internet Protocol version 6 plus legacy identifier isolation | [x] failed row reason | — |
| `clearRestoreFailure(hostId, ruleId)` | [x] observed through success and delete behavior | [x] failed row removed by lifecycle | — |
| `promptForwardPort()` | [x] warn/pick/cancel/prompt | — | — |

### PortForwardTreeProvider

| Function | Unit | Integration |
|----------|------|-------------|
| `addForward / removeForward` | [x] add/multi, remove by port+conn | — |
| `getForwardsForConnection(id)` | [x] empty/filter | — |
| `getChildren(element?)` | [x] explicit empty row/host groups/active-first/disconnected/unavailable/saved/dedup/orphan/restore failure/snapshot reuse/host rename and removal invalidation | [x] active↔saved↔restored lifecycle and failed reason |
| `getParent(element)` | [x] active and saved rows return stable server group | [x] grouped lifecycle |
| `cleanupDisconnectedForwards()` | [x] remove disconnected or incapable, keep capable connected | — |
| `dispose()` | [x] releases host and connection event subscriptions | — |

### Integration Test Flows

7 flows: full lifecycle, tree view lifecycle, multi-server isolation, delete permanently, manual activation, no-conn warning, partial restore failure. All [x] implemented.

### Pending

- E2E Docker: 6 flows (real forward/stop/restore/conflict/unavailable/multi-OS)
- Chaos: 7 methods in coverage-manifest (scenarios pending)
