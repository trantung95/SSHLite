# SSH Lite: all features

What each feature does and where to click. Secure Shell (SSH) servers get everything on this page. File Transfer Protocol (FTP) servers get the file features only; see [FTP and FTPS servers](#ftp-and-ftps-servers).

[README](../README.md) · [All commands](COMMANDS.md)

## Contents

- [Connect](#connect)
- [Browse and edit files](#browse-and-edit-files)
- [Search](#search)
- [Terminal](#terminal)
- [Watch and manage a server](#watch-and-manage-a-server)
- [Keys, snippets and scripts](#keys-snippets-and-scripts)
- [Port forwarding](#port-forwarding)
- [Activity and audit log](#activity-and-audit-log)
- [Backups](#backups)
- [The pixel coder](#the-pixel-coder)
- [Background work and clean-up](#background-work-and-clean-up)
- [Keyboard shortcuts](#keyboard-shortcuts)

---

## Connect

### Add a server
Click **+** in the **Hosts** panel, choose SSH or FTP and answer the questions. Servers in `~/.ssh/config` appear by themselves. Expand the server and click a user to connect. **Add User...** adds another account to the same server.

SSH Lite signs in with a key (RSA, Ed25519 or ECDSA, with or without a passphrase), an SSH agent or a password. Passwords are kept in the secret store of your operating system.

### Many servers in one window
Connect to as many servers as you like; there is no window per server. The icon colour shows the state: green is connected, yellow is reconnecting, orange means the last attempt failed. Hover an orange server to read the error.

### Organise the list
**Filter Hosts** hides servers that do not match. **View Hosts as Tree** groups them by protocol. Right-click a server for **Rename Host**, **Edit Host**, **Copy Host** and **Set Tab Label**, which puts a short name such as `PROD` on its editor tabs.

### Import and export connections
Use the **Import / Export / Sync** menu of the Hosts panel. An import shows your current servers next to those in the file, and you choose which to keep. Passwords are never exported.

### FTP and FTPS servers
Plain FTP, FTP over TLS (FTPS) and anonymous login. You can browse, edit, upload, download, move, copy and filter files. FTP has no shell, so terminals, search, monitoring, server backups and port forwarding are not available.

### Windows servers
Servers that run OpenSSH for Windows work too: files, search, processes, services, the monitor, snippets and terminals. Sudo Mode and the crontab editor do not apply to them.

### Sudo fallback
Right-click a connected server and choose **Enable Sudo Mode**. SSH Lite asks for the password once, then uses it for files your account may not write. **New File as Root…** creates a file owned by root.

---

## Browse and edit files

### Browse and edit over SFTP
Click a folder to open it and a file to edit it in a normal VS Code tab. Saving uploads the file. SSH Lite asks first and can show your changes; turn off `sshLite.confirmUpload` to upload without a question.

![A file on a server is opened, edited and saved](images/demo.gif)

### Create, rename, move and delete
Right-click for **New File**, **New Folder**, **Rename**, **Move To...** and **Delete**, or drag files to another folder or another server. You can select several files at once.

### Upload and download
Right-click a folder to upload into it, or a file or folder to download it.

### Copy, cut and paste across hosts
`Ctrl+C`, `Ctrl+X` and `Ctrl+V` work in the file tree, also from one server to another.

### Filter by name
Click the filter icon on a server or folder and type a pattern such as `*.log`. Files that do not match are hidden, and folders without a match are dimmed. Choose files, folders or both. **Deep Scan Current Filter** also looks in folders you have not opened.

![Filtering remote files by name](images/filter.gif)

### Go to any path
The toolbar has **Go to Path...**, parent, home and root. **Reveal in File Tree** finds the file of the current editor tab.

### Pinned folders
Right-click a folder and choose **Pin Folder to Credential**. It then appears under that user in the Hosts panel, one click away.

### File properties
Right-click for size, permissions, owner and dates.

### Large files and images
Files of 1 MB and more show a preview while the rest downloads. From 100 MB you can choose to read only the first or last lines, or to download the file. Images open in the image viewer.

---

## Search

### Multi-server search
Press `Ctrl+Shift+S` to search file contents on several servers at once. Choose servers and folders, match case, match whole words, use a regular expression, and include or exclude files. Click a result to open the line. **Search Here** on a folder searches only that folder.

![Searching file contents on three servers at once](images/search.gif)

Keep the results of one search in a tab while you run the next. If a search reaches the result limit (`sshLite.searchMaxResults`, 2000 by default) the panel says so.

### Find files by name
Switch the panel to file names. For a very large folder, right-click it and choose **Index Folder for Fast Filename Search**: later searches use the saved list and do not ask the server.

### Search speed
Click the **Workers** number of a server to run 1 to 50 searches side by side. SSH Lite uses `ripgrep` and `fd` when the server already has them, and `grep` and `find` when it does not.

---

## Terminal

### Integrated terminals
Click the terminal icon on a server for a full terminal in VS Code. Open as many as you need; they share one connection, so you sign in once. Full-screen programs such as `htop`, `tmux` and `vim` work.

### Terminal at any folder
Click the terminal icon on a folder or file to start in that folder.

![Terminal opened in a folder on the server](images/terminal.png)

---

## Watch and manage a server

### Server monitor
Click the monitor icon on a server and choose **Live Monitor Panel** for processor, memory and disk use with the busiest processes. It refreshes every 60 seconds while it is open; you can change or pause that.

![Live monitor of one server](images/monitor.png)

The same menu has **Diagnose Slowness**, which checks load, memory, disk and network and says what stands out, plus services, recent logs and network information.

### Process viewer
Right-click a server and choose **Show Remote Processes**. Type to find one, select it and confirm to end it.

### Service manager
**Manage Remote Service** lists the services. Choose one, then status, start, stop or restart.

### Environment inspector
**Show Remote Environment** opens the environment variables as a text document.

### Cron editor
**Edit Remote Crontab** opens the crontab in an editor tab, and **Save Remote Crontab** writes it back.

---

## Keys, snippets and scripts

### SSH key generator and push
Create a key pair from the Command Palette, then right-click a server and choose **Push Public Key to Host** to sign in with it.

### Snippet library
Save commands you use often and run them with **Run Snippet**.

### Batch command runner
Run one command on several servers and compare the output.

### Run a local script on the server
**Run Local Script on Remote** runs a script from your computer and shows its output.

### Remote diff
Right-click a file and choose **Diff with Local File** to compare it with a file on your computer: yours on the left, the server's on the right. **Show Changes** compares it with the server backup from before you edited it.

---

## Port forwarding

### Set up a port forward
In the **Port Forwards** panel, click **Create Port Forward**, choose the server and enter the ports. A database that only listens on the server is then at `localhost` on your computer.

![A web app on the server opened through a forwarded port](images/port-forward.png)

### Active and saved forwards
Each forward is saved and starts again the next time you connect. Stop, start or delete it with the icons on its row.

---

## Activity and audit log

### Activity panel
Shows connections, uploads, downloads and searches with their state and duration. You can cancel one that is running.

### Audit log
**Show Audit Log** lists the changes SSH Lite made to files on your servers.

---

## Backups

### Auto-backup and restore
SSH Lite keeps earlier versions of files you edit. When you delete a file or folder, choose **Delete with Backup** to keep a copy in a private folder on the server.

Right-click a file for **Show File Backup History** and **Show Server Backups**, or a server for **View All Backups**, to compare and restore. Server backups are stored under `/tmp`, so a server may clear them when it restarts.

---

## The pixel coder

### Animated coder and cheering banner
A small pixel-art coder in the **Support SSH Lite** panel types when you type and follows your cursor. The panel is closed until you open it. A headband with a Vietnamese flag and a short text of your choice is off by default.

### AI hooks
The coder can also react to prompts you send to AI coding assistants such as Claude Code, Codex and Gemini. For this, SSH Lite adds a hook to the settings of the assistants it finds the first time you open the panel. Remove the hooks with the gear icon, or turn off `sshLite.npcAutoSetupHooks` before you open it.

---

## Background work and clean-up

SSH Lite leaves no program on the server. While you are connected it refreshes the file tree every 10 seconds and open files every 3 seconds, and loads nearby folders ahead of time. To stop that, set `sshLite.treeRefreshIntervalSeconds` and `sshLite.fileRefreshIntervalSeconds` to 0 and turn off `sshLite.enablePreloading`.

The **...** menu of the **Remote Files** panel clears temporary files and the cache.

---

## Keyboard shortcuts

On macOS, use `Cmd` in place of `Ctrl`.

| Keys | Action |
|---|---|
| `Ctrl+Shift+C` | Connect to a server |
| `Ctrl+Shift+T` | Open a terminal |
| `Ctrl+Shift+S` | Search on servers |
| `Ctrl+Shift+F` | Filter files by name |
| `Ctrl+Shift+G` | Go to a path |
| `Ctrl+Shift+R` | Refresh files |
| `F2` | Rename |
| `Delete` (macOS: `Cmd+Backspace`) | Delete |
