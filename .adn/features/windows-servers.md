# Servers that run Windows

SSH Lite works with OpenSSH for Windows as the server. Such a server has none of the Unix tools
(`sh`, `cp`, `stat`, `grep`, `ps`, `systemctl`), so every feature that runs a command has a second
implementation for it.

## How a Windows server is recognised

`SSHConnection` reads the version text of the server during the login (`OpenSSH_for_Windows_…`).
No command is sent for it. `isWindowsServer(connection)` in `src/utils/windowsServer.ts` is the one
check that the rest of the code uses. Sudo Mode and the native file watcher are off.

## Rules

1. **Paths** are kept as SFTP writes them: `/C:/Users/me`. `/` lists the drives. Convert with
   `toWindowsPath()` / `fromWindowsPath()` at the border to a script only. Paths typed by the user
   go through `normalizeTypedPath()`, and `withServerCase()` where the path is kept afterwards.
2. **Commands** go through `runPowerShell(connection, script, values)`. The login shell may be
   cmd.exe, PowerShell or Git bash; the script is one encoded word, so none of them can interpret a
   file name. Never put a name into the script text: pass it in `values`.
3. **Length**: cmd.exe takes 8191 characters. `powerShellCommand()` compresses a script that is
   longer than 8000 and throws when that is not enough. Short ones are sent as they are: virus
   scanners hold a packed script about half a second longer. A script or a list of names without a
   limit goes over standard input: `longPowerShell()` in `src/utils/windowsInput.ts`.
4. **Output**: write with `$out.Write()` / `$out.WriteLine()` (UTF-8). End a script that changes
   something with a word such as `COPIED` and check for it: an empty answer is no success.
5. **Names**: Windows ignores upper and lower case, and silently changes or drops some names
   (`a:b`, `end.`, `NUL`). Other programs can still make a file named `end.`, and SFTP then takes
   its neighbour `end`. So `SSHConnection` refuses to list, read, write or make a path with such a
   name in it (`windowsPathProblem()`), and deletes or renames it through PowerShell, which finds
   the right one with the prefix `\\?\`. New names are checked in the input boxes too.
6. **Links**: SFTP lists a junction as an ordinary folder. Never delete or copy a folder on Windows
   by walking through it over SFTP: use `windowsFiles.ts`, or `isFolderLink()` while walking.
   What cannot be told from a link is never deleted or written through.
7. **No Unix command** may reach a Windows server, not even one that would only fail: PowerShell
   takes the quotes `‘ ’ ‚ ‛` for `'`, so a file name in a Unix command could run as code there.

## Files (`src/services/windowsFiles.ts`, `src/utils/remoteLines.ts`)

| Feature | On a Windows server |
|---|---|
| Copy, delete a folder | PowerShell. Links are copied and removed as links. A copy that fails leaves nothing behind |
| Move | SFTP rename, then PowerShell when that is refused (another drive) |
| Rename that changes only the case | Two SFTP renames through a third name |
| Save over a hidden or system file | Written in place, because Windows refuses to create over it |
| Delete a read-only file | The mark is removed first, as `rm` on Unix does not look at it either |
| Preview, first/last lines, line range | Read in parts over SFTP; UTF-16 with a byte order mark is understood |
| Backups | `%LOCALAPPDATA%\ssh-lite-backups`; a folder is kept as a folder, not as an archive. `.sources` holds the original paths |
| Properties | Attributes, owner and times instead of the Unix mode |
| Download or copy a folder to another server | Links to folders are skipped and reported by a download, and stop a copy |

## Uploads, Compress, Extract, Follow Log

| Feature | On a Windows server |
|---|---|
| Upload | As elsewhere: a temporary file that gets the name when it is complete. Names that Windows refuses, or that differ only in upper and lower case, are left out and named. A file with rights of its own, hard links, or a "hidden" or "system" mark is written in place (`moreThanMode.ts`), because a new file would lose them. A read-only file is not replaced |
| Compress, Extract Here | `windowsArchives.ts`, see below |
| Follow Log | A loop of its own in the terminal (`followLog.ts`), because `Get-Content -Wait` ends when the log is rotated. Loggers can still write, rename and delete the file. UTF-16 with a byte order mark is understood |
| Change Permissions | Not available: there is no Unix mode. The menu entry stays, as for Crontab, and a message says so |
| Port forwards, jump host | Done by `sshd`, which does three things otherwise than on Unix (`windowsChannel.ts`). It opens a channel also when nobody answers, after two seconds, and closes it at once: taken as "Connection refused". For `localhost` it tries `::1` only: SSH Lite asks for `127.0.0.1` and `::1` itself. It opens a reverse port that another program uses, and takes its connections: the port is looked up first, and refused |

`windowsArchives.ts` keeps the promises of the Unix scripts: a folder `.sshlite-…` next to the result, a
move to the final name that never replaces anything, nothing left after an error, Cancel or a lost
connection, and the clean-up never enters a junction.

- **.NET, not `tar.exe`**, reads and writes `.zip`, `.tar.gz`, `.tar` and `.gz`. `tar.exe` (3.8.9) read
  UTF-8 names as the code page of the server, skipped such names in archives of the "pax" kind and
  crashed when it converted them.
- **`.tar.xz` and `.tar.bz2`** need `tar.exe` (Windows 10, Server 2019), only to unpack the bytes: it gets
  a tar header in front, so that the archive is the content of one file, and writes that. The same header
  follows at the end; without it in the output, the archive was damaged. If the program is missing, the
  message names it.
- **Left out and named**: paths out of the folder, names that Windows cannot store (drive letters and
  alternate data streams too), names that differ only in upper and lower case, links, devices.
- **.NET does not check everything**: `GZipStream` stops without an error after the first of several parts
  and in a file that was cut off, `ZipArchive` compares no checksum. The script does both.
- **Cancel**: the script waits for the end of its input, as `serverJob.ts` does. Only `ReadAsync` of a
  `FileStream` over the handle reports it while the script works; the stream of `[Console]` does not.

## Search (`src/connection/windowsSearch.ts`)

One PowerShell script walks the folders and reads the files through .NET; a search is always one
command, because starting PowerShell takes more than a second. The script comes over standard input,
so the length of a command does not limit the patterns or a list of files. It is read with a
`FileStream` over the handle: `[Console]::In` stops in the middle of an input longer than 32 KB.

- **Patterns**: `createPathFilter()` in the extension decides, as for other servers. The script gets
  a rough regular expression that may let through too much, never too little.
- **Expressions** are written in .NET's syntax by `toDotNetRegex()`. .NET tries `.*foo` from every
  character, so an expression that begins with a run is tied to the start of the run. One part of
  1 MB may take 10 seconds; after three files that take longer the search stops and says so.
  Two things .NET does otherwise are put right: the three forms of sigma are one letter in a search
  in any case, and a range such as `[\t- ]` does not hold the line break.
- **Encodings**: UTF-8, UTF-16 with a byte order mark, and the code page of the server for single
  lines that are no UTF-8. Lines are counted in the bytes, before a code page is applied.
- **Not entered, but reported**: folders that cannot be read, and a drive that is mounted in a
  folder. Links to folders are not followed. Files that are in the cloud only are not downloaded.
- **At the same time**: four searches for one connection, the others wait. Each holds a channel,
  and a server allows 10 of them by default.
- **End**: closing a channel does not stop a program on Windows. The script writes an empty line to
  standard error twice a second and ends itself when nobody reads it any more.

## System tools (`src/services/windowsSystem.ts`)

| Feature | On a Windows server |
|---|---|
| Processes, Server Monitor | .NET first, Windows Management Instrumentation (WMI) only for what .NET lacks. CPU use is measured over a short time, as percent of one processor. What the account may not read is shown as "not available", never as 0. There is no load average. The monitor waits up to 45 seconds for an answer, because a virus scanner can make every start of PowerShell take more than ten seconds |
| End a process | `taskkill /F`; Windows has no signals. The question says that the program cannot save first |
| Services | Stop and restart are refused while running services depend on the service, and the message names them |
| Crontab, Sudo Mode | Not available; the user gets a message |
| Snippets | The built-in ones have a PowerShell form. The user's own run in the login shell as typed |
| Run Local Script | `.ps1`, `.bat`, `.cmd`, `.exe`, and others with the program that is installed. `.sh` needs the bash of Git for Windows |
| Push Public Key | `administrators_authorized_keys` for administrators, as `sshd_config` of Windows asks (the message then says that the key opens all administrator accounts), else `~/.ssh/authorized_keys` |
| Open Terminal Here | `pushd "C:/..."`, which cmd.exe, PowerShell and bash all read the same way. Names with characters that one of them interprets go through an encoded PowerShell command |

Output of the user's own commands can be in an old code page; the Output channel then says how to
switch to UTF-8.

## Tests

`npm run test:windows-server` starts OpenSSH for Windows on 127.0.0.1 with a temporary key, and stops
it afterwards. It needs Windows and `SSHLITE_WINDOWS_OPENSSH`: the folder of an unpacked
`OpenSSH-Win64.zip` from `github.com/PowerShell/Win32-OpenSSH`. Nothing is installed. The commands run
as your own account, so tests may only write to the folders of `newFolder()`.

- The setup sets `SSH_TEST_ENVIRONMENT=1` for sshd. Without it, sshd opens a console window on the
  desktop for every command when it is started by a user instead of as a service.
- Do not stop a run with `timeout`: sshd and the PowerShell of a test stay behind, and the tests
  that run at that moment fail with "Connection lost".
- Started from an app of the Microsoft Store, programs get a changed view of `AppData`: a folder
  made through a link there is not where the test looks. Such a test makes its folder in the
  repository (`.sshlite-win-test-*`, removed afterwards).
- Not covered, because they need an administrator or would change the computer: starting and
  stopping a real service, `administrators_authorized_keys`, symbolic links to files.
