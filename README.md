# SSH Lite (SSH Tools)

**A visual SSH client for VS Code, with an SFTP and FTP file browser.** Browse and edit files on your servers, open terminals, search several servers at once and see what is slowing one down. You click instead of typing commands, and nothing is installed on the server.

![SSH Lite in VS Code: a file on a server is opened, edited and saved, and the live web page changes](docs/images/demo.gif)

## What you can do

<table>
<tr>
<td width="50%" valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/guide/edit-files.md"><img src="docs/images/files.png" alt="Remote file browser in VS Code with the right-click menu open"></a><br>
<b>Browse and edit remote files</b><br>
Open a file, edit it in a normal VS Code tab, save to upload. Drag files between folders and servers.
</td>
<td width="50%" valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/guide/search-servers.md"><img src="docs/images/search.gif" alt="Searching file contents on three servers at once"></a><br>
<b>Search several servers at once</b><br>
One search box instead of <code>grep -r</code> on each server. Click a result to open that line.
</td>
</tr>
<tr>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/guide/terminal.md"><img src="docs/images/terminal.png" alt="SSH terminal in VS Code opened in a folder on the server"></a><br>
<b>Open a terminal in any folder</b><br>
A full terminal, already in the right place. No second login.
</td>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/guide/monitor.md"><img src="docs/images/monitor.png" alt="Server monitor that names the problem and shows processor, memory, disk, network and services"></a><br>
<b>See what a server is doing</b><br>
The first line names the problem. One more click shows the process, folder or service behind it.
</td>
</tr>
<tr>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/guide/filter-files.md"><img src="docs/images/filter.gif" alt="Filtering remote files by name"></a><br>
<b>Filter files by name</b><br>
Type part of a name or a pattern such as <code>*.log</code>. Only matching files stay in the tree.
</td>
<td valign="top">
<a href="https://github.com/trantung95/SSHLite/blob/master/docs/guide/port-forwarding.md"><img src="docs/images/port-forward.png" alt="A web app on the server opened through a forwarded port"></a><br>
<b>Forward a port</b><br>
Reach a database or web app that only listens on the server. Forwards are saved and restart when you connect.
</td>
</tr>
</table>

**Also:** copy and paste between servers · compare with a local file · backups you can restore · edit as root · run one command on many servers · saved snippets · create and install SSH keys · import and export your server list. **[Find a guide for what you want to do](https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md)**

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

**1.0.13** - Search is reworked. It sends one command for each folder you picked instead of one for each directory, shows rows while it runs, and the panel stays usable with a million results. It names what could not be searched and why, Cancel ends the search on the server, and a click opens the right file at the right line. With Sudo Mode on, it also reads the files that only root may read. The search button is no longer cut off in a narrow panel.

**1.0.12** - New [guides](https://github.com/trantung95/SSHLite/blob/master/docs/FEATURES.md): choose what you want to do and get the steps with a recording. The images on this page now open the matching guide. The program is the same as in 1.0.9.

[Full changelog](https://github.com/trantung95/SSHLite/blob/master/.adn/CHANGELOG.md) · [All 118 commands](https://github.com/trantung95/SSHLite/blob/master/docs/COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)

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
