# Server monitor

One screen per server that answers "what is wrong right now?", and one table for all connected servers.
Design and the reasons behind it: [`docs/superpowers/specs/2026-12-29-server-monitor-design.md`](../../docs/superpowers/specs/2026-12-29-server-monitor-design.md).

## Files

| File | Role |
|---|---|
| `src/services/monitor/types.ts` | `Snapshot`, `Finding`, `MonitorView` and the messages between the page and the extension |
| `src/services/monitor/script.ts` | The shell scripts that measure, and the split of their output into sections |
| `src/services/monitor/unixCollector.ts` | Runs the scripts on Linux, macOS and BSD and makes a `Snapshot` |
| `src/services/monitor/windowsCollector.ts` | The same for Windows, with the scripts of `windowsSystem.ts` |
| `src/services/monitor/collect.ts` | `collect(connection, signal)`: chooses the collector |
| `src/services/monitor/details.ts` | What runs on a click only: folder sizes, open ports, the log of a service |
| `src/services/monitor/verdict.ts` | `judge(now, before)`: pure function from snapshots to findings. All limits are in `LIMITS` |
| `src/services/monitor/format.ts` | Bytes, percent, duration |
| `src/webviews/MonitorPanel.ts` | One server: timing, Watch, lost connection, actions |
| `src/webviews/MonitorFleetPanel.ts` | All connected servers |
| `src/webviews/monitorPage.ts` | The HTML, the content security policy and the checked messages of both panels |
| `webview-src/monitor/` | The page. It only draws the view that it is sent |

## Rules

- **Nothing runs unless the user asked.** One check when the panel opens. Watch is off by default and stops while the tab is hidden.
- **`null` means unknown.** It is never shown as 0 and never becomes a finding. What was not measured is in `Snapshot.missing` and stands at the bottom of the page.
- **The screen never says "healthy"**, only that nothing abnormal was found in what was checked.
- Every command goes through `CommandGuard.execWithDeadline()`, so that it has an end, can be cancelled and is shown in the Activity view.
- Processor use is the difference between two readings. `ps aux` gives an average since the process started and must not be used for "now".
- In a container with a limit, the limit is the total. The queue of the host says nothing about it.
- Disk space is a second command: `df` can hang for ever on a network disk that is gone.
- The page sends process numbers, paths, ports and service names back. The panel accepts only those that it sent to the page.
- Before a process is stopped or a service restarted, `measureUnlessFresh()` looks again, before **and after** the question. A process is the same one only with the same number, name and start time.
- `ServerView.old` marks numbers from before a failed check or a lost connection. Only a successful check clears it.
- Folder sizes and ports appear below the list. The page moves them into view once, when they are complete, unless the user scrolled, typed or clicked meanwhile.
- A new limit or finding goes into `verdict.ts` with a test. The page must not decide anything.

## Known limits

- The folder scan stays on one file system. Disks, btrfs subvolumes and ZFS datasets that are mounted inside the folder are named above the list, each with a button to measure it. A btrfs subvolume without a mount cannot be named; the page says that such subvolumes are not counted.
- BusyBox `df` has one text for every reason. Such a disk is listed as "(could not be read)".
- BusyBox `df` gives all mounts of one file system the name of the first one. Folders of one network share or one server are matched by counting the answers; when fewer answers than folders arrive, all but the named one are shown without an answer.
- The parts of a ZFS pool are recognised by equal free space, with a tolerance of 5%, because programs write between the two measurements. A dataset with a quota that has almost as much free space as the pool is shown as part of it.
- FreeBSD: folders that are mounted with `nullfs` in a jail are not listed.
- macOS and BSD: network disks are listed as "(not measured)", because `df` could hang on them.
- A FUSE disk whose program took the request and never answers (sshfs or rclone without a connection) holds `df` in state D, where even `kill -9` does nothing. Such a `df` stays on the server until that disk is back. While two wait, later checks do not ask that disk again; if another disk was mounted in its place meanwhile, it is still shown without an answer. The same limit of two holds for `zfs list` and for a scan of a folder with such a disk inside. `test-docker/monitor/stuck-disk.py` is such a disk.
- FUSE, NTFS and exFAT through FUSE, virtiofs and network disks are asked one by one, so that one of them hides no other. All other local disks share one `df`: when one of those hangs, none of them has a size in that check. This `df` too is not started while two of them wait.
- The size of a ZFS pool comes from `zfs list`. Where the account may not run it, only the mounted datasets count, and the pool can look emptier than it is.
- A failed "service" can also be a mount, a timer or a socket. The title says which.
- Not in this screen: IP addresses, routes, name servers, the log of the whole system, the Windows event log, and services of Linux systems without systemd.

## Tests

- Unit: `src/services/monitor/*.test.ts` (recorded answers of real servers in `fixtures/`), `src/webviews/MonitorPanel.test.ts`, `src/webviews/MonitorPage.webview.test.ts`.
- Real servers: `npm run test:docker:monitor` (systemd with a dead network disk and a hung FUSE disk, a container with limits, BusyBox pinned to two processors), `npm run test:docker:monitor-vm` (a virtual machine with ZFS, btrfs, Open vSwitch, control groups version 1 and lxcfs), `multios-monitor.test.ts` (five Linux systems), `windows-server-tools.test.ts` (needs OpenSSH for Windows).
- macOS, Windows and a Linux that is not a container: `localMachine.test.ts` measures the computer that runs the tests, on every push to GitHub, without an SSH server in between.
- Not covered by any test on a real system: Windows and macOS over SSH with the current code, the BSD family (also ZFS on FreeBSD), LXC and Proxmox themselves (lxcfs is tested in Docker with control groups version 1), systemd with control groups version 1, btrfs on several disks, a real NTFS or virtiofs disk that hangs (only its type is simulated), Windows network teams.
