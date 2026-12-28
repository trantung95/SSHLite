# SSH Lite: Visual Server Browser (SSH, SFTP, FTP)

**A visual SSH client for VS Code, with an SFTP and FTP file browser.** Browse and edit files on your servers, open terminals, search several servers at once and see what is slowing one down. You click instead of typing commands, and nothing is installed on the server.

![SSH Lite in VS Code: a file on a server is opened, edited and saved, and the live web page changes](docs/images/demo.gif)

## What you can do

<table>
<tr>
<td width="50%" valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md#browse-and-edit-files"><img src="docs/images/files.png" alt="Remote file browser in VS Code with the right-click menu open"></a><br>
<b>Browse and edit remote files</b><br>
Open a file, edit it in a normal VS Code tab, save to upload. Drag files between folders and servers.
</td>
<td width="50%" valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md#multi-server-search"><img src="docs/images/search.gif" alt="Searching file contents on three servers at once"></a><br>
<b>Search several servers at once</b><br>
One search box instead of <code>grep -r</code> on each server. Click a result to open that line.
</td>
</tr>
<tr>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md#integrated-terminals"><img src="docs/images/terminal.png" alt="SSH terminal in VS Code opened in a folder on the server"></a><br>
<b>Open a terminal in any folder</b><br>
A full terminal, already in the right place. No second login.
</td>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md#server-monitor"><img src="docs/images/monitor.png" alt="Server monitor with processor, memory, disk and process list"></a><br>
<b>See what a server is doing</b><br>
Processor, memory, disk and the busiest processes. Manage services and scheduled jobs from the same menu.
</td>
</tr>
<tr>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md#filter-by-name"><img src="docs/images/filter.gif" alt="Filtering remote files by name"></a><br>
<b>Filter files by name</b><br>
Type part of a name or a pattern such as <code>*.log</code>. Only matching files stay in the tree.
</td>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md#port-forwarding"><img src="docs/images/port-forward.png" alt="A web app on the server opened through a forwarded port"></a><br>
<b>Forward a port</b><br>
Reach a database or web app that only listens on the server. Forwards are saved and restart when you connect.
</td>
</tr>
</table>

**Also:** copy and paste between servers · compare with a local file · backups you can restore · edit as root · run one command on many servers · saved snippets · create and install SSH keys · import and export your server list. **[See all features](https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md)**

## Get started

1. Install **SSH Lite** from the Extensions view.
2. Click **+** in the SSH Lite panel and add a server. Servers in `~/.ssh/config` are already listed.
3. Expand the server and click your user name to connect.

You can sign in with an SSH key, an SSH agent or a password. Works with Linux, macOS and Windows servers over SSH, and with FTP and FTPS servers for files.

## How it compares

| | SSH Lite | Terminal only | Remote - SSH |
|---|---|---|---|
| Edit files | In VS Code | `vi`, `nano` | In VS Code |
| Installed on the server | Nothing | Nothing | VS Code Server |
| Memory the server needs | No minimum | No minimum | [1 GB, 2 GB recommended](https://code.visualstudio.com/docs/remote/ssh) |
| Several servers in one window | Yes | One session each | One per window |
| FTP servers | Files | No | No |
| Your other extensions run on the server | No | No | Yes |

Choose Remote - SSH when you want to build and debug on the server. Choose SSH Lite for small servers, shared hosting and quick changes across many servers. You can use both at the same time.

## Remote-SSH compatibility

SSH Lite runs on your own computer, also in a window that is connected with Remote - SSH. If the extension page shows **Install in Local**, click it. Downloads then go to your own home folder, and forwarded ports open on your computer:

- **Windows**: `C:\Users\<you>\...`
- **macOS**: `/Users/<you>/...`
- **Linux**: `/home/<you>/...`

## Release Notes

**1.0.9** - SSH Lite now works with servers that run Windows, checked on a real OpenSSH for Windows with cmd.exe, PowerShell and Git Bash. Copy, move, backup, search, large file preview, processes, services, Server Monitor and Open Terminal Here used to fail there. **Security:** on Linux and macOS servers, a file name could run as a command when the large file preview showed lines of that file. **Name:** the extension is now listed as "Visual Server Browser"; your servers and settings stay as they are.

**1.0.8** - Fixes for the features that start in the Hosts panel, tested on Alpine, Ubuntu, Debian, Fedora, Rocky and BusyBox servers. **Security:** Open Terminal Here no longer runs a command hidden in a folder name, server backups are no longer readable by other accounts, and a key passphrase is no longer sent to the server as a password. **Your edits:** refreshing one file no longer drops unsaved text in another, and Clear Temp Files keeps edits that were not uploaded. **Connecting:** a rejected login removes only the password that was rejected. **Search:** the same query gives the same results with any number of workers, and missing or unreadable folders are reported.

[Full changelog](https://github.com/trantung95/SSHLite/blob/master/.adn/CHANGELOG.md) · [All 117 commands](https://github.com/trantung95/SSHLite/blob/master/docs/COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)

## License

Apache-2.0

---

<div align="center">

### 🥖 Send me a Bánh Mì

#### If this extension saved you time, you could send me a Vietnamese sandwich! 🇻🇳

<sub>Scan the QR for whichever coin you want to send:</sub>

<table width="100%">
<tr>
<td align="center" valign="top" width="280">
  <img src="docs/images/donate/sol-qr.png" width="130" alt="SOL / USDT / USDC (Solana) QR"><br>
  <sub>send <b>SOL · USDT · USDC</b> — via Solana chain</sub><br>
  <sub><small>(any SPL token accepted)</small></sub><br>
  <sub><code>GURgJGXeFfbV9S4Kr1xgxCrS367w3gkCuuS8up7xiDEG</code></sub>
</td>
<td>&nbsp;</td>
<td align="center" valign="top" width="280">
  <img src="docs/images/donate/ton-qr.png" width="130" alt="TON / USDT (The Open Network) QR"><br>
  <sub>send <b>TON · USDT</b> — via The Open Network chain</sub><br>
  <sub><small>(any Jetton accepted)</small></sub><br>
  <sub><nobr><code>UQBbblS1-F3ufPBPD13EKfp28G_A_j10kXNn-XuuxQUwoIEs</code></nobr></sub>
</td>
</tr>
</table>

<sub>💡 No memo / tag required for either chain — just send the coin to the address.</sub>

<sub>⚠️ Send only the matching coin on its matching chain — wrong coin / wrong chain = lost funds</sub>

#### ☕ Made with cà phê sữa đá in Vietnam 🍜

</div>
