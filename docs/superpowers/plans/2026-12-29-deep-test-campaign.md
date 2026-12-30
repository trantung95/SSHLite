# Deep test campaign: every feature, every control, several independent rounds

All three pieces of work it waited for are on `master` since 2026-12-30 (`71f5ac6`): the rewritten search, the roadmap features and the new Server Monitor.

New, and so far tested mostly by the people who wrote them: search; jump hosts and proxies; groups of hosts; import of connections (PuTTY and others); uploads, archives and permissions; following a log; reverse and SOCKS port forwards; Server Monitor and Monitor All Connected Servers. The older features count just as much.

Known gaps to close: the Docker suites of the monitor (`npm run test:docker:monitor`, `npm run test:docker:monitor-vm`) are not part of the GitHub workflow; the current code has not run against a Windows server over real SSH (`SSHLITE_WINDOWS_OPENSSH`, the download needs the consent of the owner); nine PuTTY tests run only with `SSHLITE_TEST_REGISTRY=1`, because they write to the registry.

## What the owner asked for

> khi 3 conversation này kết thúc thì tạo conversation khác để test sâu từng tính năng và fix, đi recursive nhé,
> để ý những edge cases, race condition
> di chuyển chuột, hover để xem những tính năng nào hiển thị, những tính năng nào chỉ có trong docs, những tính năng nào có trong command. test hết tụi nó. chụp màn hình từng bước để tìm tính năng test đệ quy từng nút bấm, từng ô tick, từng ký tự, vân vân
> các edge case về bảo mật, injection, ký tự ngôn ngữ đặc biệt
> dùng nhiều container để test thực tế
> các icon, tính năng cần consistancy giữa những nơi khác nhau
> tính năng phải hoạt động đúng, hiệu quả
> các tính năng backup, clean up phải hoạt động tin cậy
> lập một đội kỹ thuật viên, một đội hacker để tìm lỗi rồi tự động fix
> free to use resources, test thật nhiều vòng độc lập

Added later the same day:

> đúng vậy, test sâu tới từng config nhé

## Two teams

- **Engineers** walk through the product the way a user does, compare it with what the documentation promises, and repair what is wrong.
- **Hackers** attack the extension from a hostile server, a hostile file and a hostile configuration. The targets are only this extension and containers of this campaign.

A finding is accepted when somebody other than its finder has reproduced it. Every repair comes with a test that failed before it, at each level where the fault can live (`AGENTS.md`, "Bug-fix regression policy").

## Step 1: the list of everything there is

Build one table with a row for each feature and three columns: seen in the interface, listed as a command, described in the documentation.

- **Interface:** run the packaged extension in the real VS Code of `docs/screenshots` (container, driven by a script). Start with the first screen. Hover over every row, icon and title, open every menu, and take a picture at each step. Every new button, box, input or menu entry becomes a new starting point, until nothing new appears.
- **Commands:** `contributes` in `package.json` (commands, menus, key bindings, settings, views).
- **Documentation:** `README.md`, `docs/FEATURES.md`, `docs/guide/`, `docs/COMMANDS.md`, `.adn/`.

A feature that is missing from one column is a finding: hidden, undocumented, or promised and not there.

## Step 2: test each row

For each control: the normal case, empty, very long, cancel half way, twice in quick succession, with the keyboard only, after a lost connection, and on each kind of server (Linux with GNU tools, BusyBox, several distributions, FTP, Windows).

| Area | Look for |
|---|---|
| Race conditions | Two operations on one file, disconnect or reconnect during an operation, two windows of VS Code, a change on the server during an upload, closing a panel while it loads |
| Injection and security | Names, paths, server banners, command output, environment values, imported files and settings that contain quotes, `$(...)`, backquotes, line breaks, leading dashes, `../`, markup, command links, terminal escape codes; symbolic links that lead elsewhere; secrets in logs, exports, temporary files and process lists |
| Languages | Vietnamese with composed and decomposed accents, Chinese, Japanese, Arabic, emoji, characters without width, names that are not valid UTF-8, files in other encodings, both kinds of line ends |
| Consistency | One action has one icon, one name and one place everywhere (`AGENTS.md`, "Tree Inline Icon Order"); the same words in menu, command, guide and message |
| Efficiency | Number of commands and connections per action, no polling unless chosen, large folders and large files, memory after many operations |
| Backup and clean-up | Every promise "a backup is made" is true and the backup can be restored; full disk, no permission and a lost connection never lose the old file; temporary files, processes, port forwards and watchers are gone afterwards, on the server and on this computer |

### Every setting

Take all settings from `contributes.configuration` in `package.json`, and besides them everything a host can be configured with (saved hosts, `~/.ssh/config` options, credentials, per-host choices, imported files). One row in the table for each, with these columns:

- **It has an effect.** Change it and observe the difference in the running extension, not only in the code. A setting that nothing reads is a finding (`sshLite.largeFileSizeThreshold` was one).
- **When it takes effect:** at once, for the next connection, or after a restart, and whether the documentation says so. Change it also while a connection, a transfer, a search or a watch is running.
- **Every value:** each choice of a list, on and off, the default, the smallest and largest number, zero, a negative number, a fraction, an empty text, a very long text, a value of the wrong type written directly into `settings.json`, and a value that an older version used.
- **Every level:** user, workspace and folder, two that contradict each other, and a workspace that is not trusted. Can a repository that somebody else wrote change a setting so that a command runs, a file is overwritten or a secret leaves the computer?
- **Together:** settings that touch the same behaviour, in pairs.
- **The same everywhere:** name, default, limits and description agree between `package.json`, `.adn/configuration/settings-reference.md`, the guide and the code that reads it.

## Step 3: rounds

1. A round covers all areas with people who did not see the results of the round before.
2. After the repairs of a round: all unit tests, all Docker suites, the Windows suites, the quick and the deep chaos run.
3. The campaign ends after two independent rounds in a row without a new confirmed fault.
4. Keep a record in this folder: the table of step 1, each finding with its proof, its repair and its test, and what could not be tested and why.

## Rules

- Work in a worktree of its own. Containers get their own project name and their own ports; see `.adn/lessons.md` about sessions that share the test servers.
- Never test against a real server of the owner, and never read the real `~/.ssh` of this computer.
- Commit on the branch of the campaign. Pushing to `master`, a new version and a release are decided by the owner.
- Do not remove a feature to get rid of a fault. Report it when a repair would change how something is meant to work.
