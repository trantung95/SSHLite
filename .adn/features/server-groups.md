# Server Groups

Groups in the Hosts panel, and commands that work on a whole group.

## Storage

`sshLite.hostGroups` (application scope, user settings only) maps a server to a group name. The key is `host:port`, for File Transfer Protocol (FTP) servers `ftp/host:port` (`groupKey()` in `src/services/hostGroups.ts`). It is a setting of its own, not a field of `sshLite.hosts`, because servers from `~/.ssh/config` can be in groups too and SSH Lite does not store those.

- A server with all its accounts is in one group at most. A route (jump host or proxy) is not part of the key, so two servers with the same address behind different jump hosts share their group.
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

`src/import/` reads PuTTY (registry export, or session files on Linux and macOS), WinSCP (`WinSCP.ini`, registry) and FileZilla (`sitemanager.xml`). `src/commands/programImportCommands.ts` asks for the source and opens the review page of [connection-portability.md](connection-portability.md).

- Passwords are never imported.
- Folders become groups. Jump hosts, tunnels and proxies become the route of the server.
- FileZilla "use Transport Layer Security (TLS) if available" becomes required TLS, with a warning. FTP with implicit TLS and Telnet are left out and named.
- FileZilla folders deeper than 50 levels are cut off in the group name, with a warning.
- PuTTY keys (`.ppk`): unencrypted RSA keys of version 2 work. Version 3 is refused with advice to export the key.
- A program that a session runs to connect becomes `proxyCommand`, shown on the page and asked about again before its first run.

## Tests

Unit: `src/services/hostGroups*.test.ts`, `src/import/*.test.ts`. Real servers: `src/integration/lab-groups.test.ts`, `lab-import.test.ts`. The import files in the tests were written by hand after the documented formats, not saved by the programs.
