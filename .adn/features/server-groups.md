# Server Groups

Groups in the Hosts panel, and commands that work on a whole group.

## Storage

`sshLite.hostGroups` (application scope, user settings only) maps a server to a group name. The key is `host:port`, for File Transfer Protocol (FTP) servers `ftp/host:port`, and for servers behind a jump host or proxy `via=<route>/host:port` with the encoded route (`groupKey()` in `src/services/hostGroups.ts`). It is a setting of its own, not a field of `sshLite.hosts`, because servers from `~/.ssh/config` can be in groups too and SSH Lite does not store those.

- A server with all its accounts is in one group at most. A route (jump host or proxy) is part of the key: two servers with the same address behind different jump hosts are two servers, each with its own group.
- `readHostGroups()` reads the global value only: a workspace must not decide which servers a group command runs on.
- Changes go through one queue, so two quick changes cannot overwrite each other.
- `followHostGroups()` moves the entry when a host is edited, `forgetHostGroups()` drops it when the last account of a server is removed, `importHostGroups()` takes groups from an import: a new server gets the group of the file, a saved server keeps its own (or none) unless the version of the file is chosen for one of its accounts.

## Commands

| Command | What it does |
|---|---|
| `sshLite.moveToGroup` | One or more server rows into a group that exists, a new one, or none |
| `sshLite.renameGroup`, `sshLite.removeGroup` | Change the group only. The servers stay |
| `sshLite.runCommandOnGroup` | Asks whether to connect missing servers, shows the list of servers, then runs like **Batch Command on Hosts**. FTP servers are left out and named |
| `sshLite.searchInGroup` | Opens the search page with all servers of the group |

**LITE**: nothing connects or runs without a question. Groups cost no command on any server.

## Import from other programs

`src/import/` reads PuTTY (registry export, or session files on Linux and macOS), WinSCP (`WinSCP.ini`, registry, registry export) and FileZilla (`sitemanager.xml`). `src/commands/programImportCommands.ts` asks for the source and opens the review page of [connection-portability.md](connection-portability.md).

- Passwords are never imported.
- Folders become groups. Jump hosts, tunnels and proxies become the route of the server. A jump host with a key file is added as an entry of its own, because a route holds no key.
- What an entry has and SSH Lite does not take over (port forwardings, a command after the login, start folder, comment and so on) is named on the page: `Findings.skip()`.
- PuTTY on Windows writes session names in the code page of that Windows. The code page of this computer is read from the registry; for a `.reg` file of a computer with another code page the names can be wrong. WinSCP and FileZilla write UTF-8.
- In a local proxy command PuTTY reads `\n` and `\t` as new line and tab, so a path needs `\\`. An entry with single backslashes that make a new line is left out, with this explanation.
- FileZilla "use Transport Layer Security (TLS) if available" becomes required TLS, with a warning. FTP with implicit TLS, FTP through a proxy, Telnet, SOCKS4 and Telnet proxies, and commands on a proxy are left out and named.
- FileZilla folders deeper than 50 levels are cut off in the group name, with a warning.
- PuTTY keys (`.ppk`) of version 2 and 3 work, with or without a passphrase: RSA, DSA, ECDSA and Ed25519. `src/connection/puttyKey.ts` opens them in memory, because ssh2 itself reads only version 2 with RSA or DSA; nothing is written to disk. Opening a version 3 key with a passphrase takes one to three seconds (Argon2, `src/connection/argon2.ts`). Ed448 keys and keys with a certificate are refused with advice to use PuTTYgen.
- A program that a session runs to connect becomes `proxyCommand`, shown on the page and asked about again before its first run.

## Tests

Unit: `src/services/hostGroups*.test.ts`, `src/import/*.test.ts`. Real servers: `src/integration/lab-groups.test.ts`, `lab-import.test.ts`. The files in `src/import/fixtures/` were written by PuTTY, PuTTYgen, WinSCP and FileZilla; its `README.md` names the versions.
