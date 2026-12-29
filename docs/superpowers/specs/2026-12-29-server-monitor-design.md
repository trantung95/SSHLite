# Server monitor: one screen that answers "what is wrong right now?"

Date: 2026-12-29. Branch: `feature/server-monitor`.
Mockup: [2026-12-29-server-monitor.html](../mockups/2026-12-29-server-monitor.html).
This design replaces the Server Monitor section of
[2026-08-10-ui-refactor-roadmap-design.md](2026-08-10-ui-refactor-roadmap-design.md), including its
automatic refresh every 60 seconds.

## Why

The Monitor button opens a list of nine entries that overlap, and several of them are wrong:

- "Diagnose" can say that a server is healthy while a process uses a whole processor.
- "Watch (5s)" prints a single sample of zeros on Linux.
- The processor column comes from `ps aux`, which is an average since the process started.
- Total processor use is missing on Linux.
- The panel runs commands every 60 seconds without being asked, also when its tab is hidden.
- One command that never answers freezes the whole panel.
- A server with several users silently uses the first connected one.

## Goals

1. One click on Monitor opens the answer, not a menu.
2. The first line names the biggest problem in plain words. The rows below it show the evidence, and
   a click on a row shows the cause.
3. Every number is a measurement of this moment, or is marked as unknown or old. Nothing is cut
   without saying so.
4. One command per check, about one second, nothing installed on the server.
5. One table for all connected servers.

## Not in this version

Graphics processors, history stored between sessions, alerts in the background, a status strip beside
the terminal, and always-visible numbers in the Connections tree.

## Anti-goals

- The word "healthy". The screen says what it checked and what it did not.
- Any command that the user did not start. Watch is off by default and pauses while the tab is hidden.
- A wall of charts.

## Approaches

| Approach | For | Against |
|---|---|---|
| **One screen: verdict, five rows, detail on click (chosen)** | Answers first; one measurement is enough | Less to look at than a dashboard |
| Dashboard of charts | Looks rich | Charts need continuous polling to have any content |
| Strip under the terminal | Smallest, often requested by users | Shows that something is wrong, not why |

The user approved the first one on 2026-12-29 and asked for all of it, including the table of
servers that the mockup marked as a second step.

## The screen

From top to bottom, with the copy of the mockup:

1. **Who**: server name, `user@host`, operating system, processors, uptime. Tools on the right: "Check
   again", Watch (Off, Every 10 s, Every 30 s, Every 60 s).
2. **Verdict**: icon, one sentence, one line of evidence. Further findings follow under it in order of
   weight. Things that could not be measured are listed as "Not checked: …".
3. **Five rows**: Processor (CPU), Memory, Disk, Network, Services. Each row has a bar, a sentence and a
   figure. While Watch is on, a row also has a line of the last 60 samples; a sample that failed is a gap.
4. **Detail** of the selected row. The row of the main finding is selected at first.
   - CPU: User, System, Waiting for disk, Taken by the host; load; processes by CPU use now.
   - Memory: used, cache, available, swap; processes by memory.
   - Disk: every disk. "See what fills it" measures one folder level at a time, on a click only.
     "Show in Remote Files" opens the folder.
   - Network: receive and send rate per interface. "Show open ports" lists listeners on a click, each with
     "Forward to this computer".
   - Services: failed services with "View log" and "Restart…", and "Manage all services…".
   - Process rows have "Stop…", with the confirmation that Remote Processes already uses.
5. **Foot**: when it was checked, how long that took, "Open htop in a terminal".

Status is always an icon, words and a colour together. Amber marks only the selected row. All colours
come from the VS Code theme.

### States

| State | What the screen shows |
|---|---|
| First check | "Checking X", and that this takes about a second |
| Partly measured | The numbers that exist; the rest is "unknown" and listed as not checked |
| Check failed or timed out | Why, and the previous numbers dimmed with their time |
| Connection lost | "Connection to X was lost", "Reconnect"; no action buttons on old data |
| Watch and hidden tab | Paused; one check when the tab is shown again |
| Watch after three failures in a row | Watch turns off and says so |

### Several servers

`SSH Lite: Monitor All Connected Servers` opens a table of the connected SSH servers. The worst server is
first. Each server is checked once, at most four at the same time, and each row fills in when its
answer arrives. A row opens the screen of that server. There is no Watch in this table.

## Measuring

**Linux and other Unix systems**: one `sh -c` script. It reads `/proc/stat`, `/proc/uptime`,
`/proc/net/dev`, `/proc/diskstats` and `/proc/[pid]/stat` twice, one second apart, and in between
`/proc/meminfo`, `/proc/pressure`, `/proc/loadavg`, control group limits (versions 1 and 2), failed
systemd units and process owners. Disk space is a second command on its own channel, because `df` can
hang for ever on a network disk that is gone.

**Systems without `/proc`** (macOS, the BSD family): `sysctl`, `vm_stat`, `ps`, `df`. What cannot be measured is
unknown.

**Windows**: the existing `readWindowsStatus` and `readWindowsServices`.

Rules:

- Processor use is the difference between two samples. A process is identified by its number and its
  start time, so a reused number is not mistaken for the same process.
- In a container with a limit, the limit is the total, not the memory or the processors of the host.
- The processes of the measurement itself are left out.
- `null` means unknown and is never shown as 0.
- Every command has a deadline in the extension. At the deadline the channel is closed.
- Sudo Mode is not used for measuring: a check must never ask for a password.

## Verdict

A pure function from a snapshot to an ordered list of findings. Critical findings come first.

| Finding | Condition | Level |
|---|---|---|
| No memory left, processes were ended | `oom_kill` rises between two checks | critical |
| Disk full | more than 97% of space used and less than 10 GB left, or more than 97% of inodes used | critical |
| Memory is short | available below 10% and (swap-in, or memory pressure of 10% or more) | critical |
| Services failed | one or more | critical |
| Processor is the bottleneck | use of 90% or more, and either more runnable tasks than processors or processor pressure of 20% or more | critical |
| Processor is fully used | use of 90% or more, and nothing is known to wait | warning |
| One process uses a whole processor | 90% or more of one processor, total below 90%, and more than one processor | note |
| Container is at its limit | throttled in more than 25% of periods | critical |
| Disk is the bottleneck | input and output pressure of 20% or more, or 60% busy and slow answers | critical |
| A disk did not answer | `df` gave no answer for it | warning |
| Disk nearly full | more than 90% of space used and less than 50 GB left, or more than 90% of inodes used | warning |
| Little memory left | available below 10% and below 4 GB | warning |
| Host takes processor time | steal above 10% | warning |
| Restarted recently | up for less than an hour | note |
| Processes were ended for lack of memory since the start | `oom_kill` above 0 | note |

The pressure limits are judgement calls, not published standards. They live in one table in the code.

## What happens to the old entries

| Old entry | New place |
|---|---|
| Live Monitor Panel | This screen, opened directly |
| Quick Status, Diagnose Slowness | The verdict |
| Watch (5s) | Watch |
| Live Terminal | "Open htop in a terminal" |
| Network Info | Network row for the speed and the open ports. IP addresses, routes and name servers have no place any more |
| List Services, Check Service | Services row for failed ones, Remote Services for all. The list of a Linux server without systemd is dropped |
| Recent Logs | The log of a failed service. The log of the whole system and the Windows event log are dropped: `journalctl` in a terminal shows them |

The command identifiers `sshLite.quickStatus` and `sshLite.diagnoseSlowness` stay registered and open the
new screen, so existing key bindings keep working. They leave the Command Palette. The separate output
channel of the monitor is removed.

## Safety

- Every value from the server is inserted as text, never as markup. The page has a strict content
  security policy.
- Every message from the page is checked. Paths, process numbers, ports and service names must be ones
  that the extension itself sent to the page.
- Stopping a process and restarting a service ask first, with the server name in the question.
- FTP connections are refused through `assertCapability`.

## Left to the builder

File split, message names, exact wording of evidence lines.
