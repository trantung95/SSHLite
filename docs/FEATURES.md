# SSH Lite guides

**Find what you want to do and click it.** Each guide has the steps, and nearly all have a recording of the real extension.

[🔌 Connect to servers](#connect) · [📁 Browse and edit files](#browse-and-edit-files) · [🔍 Search](#search) · [💻 Terminal](#terminal) · [📊 Watch and manage a server](#watch-and-manage-a-server) · [⚡ Keys, snippets and scripts](#keys-snippets-and-scripts) · [🔀 Port forwarding](#port-forwarding) · [🗂️ Activity and extras](#activity-and-audit-log)

New here? Start with **[Add a server and connect](guide/add-server.md)**, then **[Edit files on a server](guide/edit-files.md)**.

<a id="connect"></a>

## 🔌 Connect to servers

| I want to... | Guide |
|---|---|
| Add a server and connect | **[Add a server and connect](guide/add-server.md)** |
| Reach a server that is behind another server | **[Go through a jump host](guide/jump-host.md)** |
| Connect through a SOCKS5 or HTTP proxy, or a program | **[Connect through a proxy](guide/proxy.md)** |
| Find or label servers in a long list | **[Organize the server list](guide/organize-servers.md)** |
| Put servers into groups, and run a command or search on a whole group | **[Group servers and use a whole group](guide/server-groups.md)** |
| Move my servers to another computer, or share them | **[Import and export servers](guide/import-export.md)** |
| Take over my servers from PuTTY, WinSCP or FileZilla | **[Import from PuTTY, WinSCP or FileZilla](guide/import-programs.md)** |
| <a id="ftp-and-ftps-servers"></a>Work with an FTP or FTPS server | **[FTP and FTPS servers](guide/ftp.md)** |
| Edit a file that my account may not write | **[Edit files as root](guide/edit-as-root.md)** |

<a id="browse-and-edit-files"></a>

## 📁 Browse and edit files

| I want to... | Guide |
|---|---|
| Open and edit a file on a server | **[Edit files on a server](guide/edit-files.md)** |
| Create, rename, move or delete files | **[Create, rename, move and delete](guide/manage-files.md)** |
| Upload or download files and folders | **[Upload and download](guide/upload-download.md)** |
| Pack files into an archive, or unpack one | **[Compress and extract](guide/archives.md)** |
| Copy files from one server to another | **[Copy between folders and servers](guide/copy-between-servers.md)** |
| <a id="filter-by-name"></a>Show only files with a certain name | **[Filter files by name](guide/filter-files.md)** |
| Jump to a folder by its path | **[Go to a path](guide/go-to-path.md)** |
| Keep a folder one click away | **[Pin a folder](guide/pin-folder.md)** |
| See size, permissions and owner | **[File properties](guide/file-properties.md)** |
| Change who may read, change or run a file | **[Change permissions](guide/permissions.md)** |
| Compare a server file with a file on my computer | **[Compare files](guide/compare-files.md)** |
| Undo an edit or restore an earlier version | **[Restore an earlier version](guide/backups.md)** |
| Open a very large file or log | **[Large files](guide/large-files.md)** |
| Watch new lines of a log | **[Follow a log](guide/follow-log.md)** |

<a id="search"></a><a id="multi-server-search"></a>

## 🔍 Search

| I want to... | Guide |
|---|---|
| Search text in files on several servers | **[Search inside files](guide/search-servers.md)** |
| Find a file when I know its name | **[Find files by name](guide/find-files.md)** |

<a id="terminal"></a><a id="integrated-terminals"></a>

## 💻 Terminal

| I want to... | Guide |
|---|---|
| Open a terminal on a server or in a folder | **[Open a terminal](guide/terminal.md)** |

<a id="watch-and-manage-a-server"></a><a id="server-monitor"></a>

## 📊 Watch and manage a server

| I want to... | Guide |
|---|---|
| See processor, memory, disk and network use | **[See what a server is doing](guide/monitor.md)** |
| Find out why a server is slow | **[Find out why a server is slow](guide/diagnose.md)** |
| Check all connected servers | **[Check all servers at once](guide/monitor-all.md)** |
| Find out what fills a disk | **[Find out what fills a disk](guide/disk-space.md)** |
| Find or stop a process | **[Find or stop a process](guide/processes.md)** |
| Start, stop or restart a service | **[Manage services](guide/services.md)** |
| See the environment variables | **[Environment variables](guide/environment.md)** |
| Change scheduled jobs | **[Edit scheduled jobs](guide/crontab.md)** |

<a id="keys-snippets-and-scripts"></a>

## ⚡ Keys, snippets and scripts

| I want to... | Guide |
|---|---|
| Sign in with a key instead of a password | **[Create and install an SSH key](guide/ssh-keys.md)** |
| Save commands that I use often | **[Command snippets](guide/snippets.md)** |
| Run one command on many servers | **[Run a command on many servers](guide/batch-commands.md)** |
| Run a script from my computer on a server | **[Run a local script on a server](guide/local-scripts.md)** |

<a id="port-forwarding"></a>

## 🔀 Port forwarding

| I want to... | Guide |
|---|---|
| Open a database or web app that only the server can reach | **[Forward a port](guide/port-forwarding.md)** |
| Let a server open a web app that runs on my computer | **[Let a server reach your computer](guide/reverse-forwarding.md)** |
| Open many internal pages through one server | **[Browse through a server](guide/socks-proxy.md)** |

<a id="activity-and-audit-log"></a><a id="the-pixel-coder"></a><a id="background-work-and-clean-up"></a>

## 🗂️ Activity and extras

| I want to... | Guide |
|---|---|
| See what SSH Lite did on my servers | **[Activity and audit log](guide/activity-log.md)** |
| Reduce background traffic, or clear caches | **[Background work and clean-up](guide/background-work.md)** |
| Use or silence the pixel coder | **[The pixel coder](guide/pixel-coder.md)** |

## 🧭 Where to click

Click the SSH Lite icon in the Activity Bar of VS Code. It has five panels:

| Panel | What is in it |
|---|---|
| **Support SSH Lite** | The pixel coder, and links to rate the extension or report a problem |
| **Hosts** | Your servers. Add, connect, organize. Right-click a connected server for processes, services, scheduled jobs and scripts |
| **Remote Files** | The files of connected servers. Right-click for every file action; the toolbar has paths, search and filters |
| **Activity** | What is running and what is done |
| **Port Forwards** | Create, stop, start and delete forwards |

Some features need SSH. On FTP servers you get the file features only; see [FTP and FTPS servers](guide/ftp.md).

## ⌨️ Keyboard shortcuts

On macOS, use `Cmd` in place of `Ctrl`.

| Keys | Action | Works when |
|---|---|---|
| `Ctrl+Shift+C` | Connect to a server | The Hosts panel is active |
| `Ctrl+Shift+T` | Open a terminal | A server is connected |
| `Ctrl+Shift+S` | Search on servers | Remote Files is active |
| `Ctrl+Shift+F` | Filter loaded files by name | Remote Files is active |
| `Ctrl+Shift+G` | Go to a path | Remote Files is active |
| `Ctrl+Shift+R` | Refresh files | Remote Files is active |
| `Ctrl+C`, `Ctrl+X`, `Ctrl+V` | Copy, cut, paste | Remote Files is active |
| `F2` | Rename | Remote Files is active |
| `Delete` (macOS: `Cmd+Backspace`) | Delete | Remote Files is active |

---

[README](../README.md) · [All commands](COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
