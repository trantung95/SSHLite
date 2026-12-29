# Follow a log

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Watch new lines of a log appear while the program on the server writes them.

![Following a log from the right-click menu](../images/guide/follow-log.gif)

## Steps

1. Right-click the log in **Remote Files** and choose **Follow Log**.
2. A terminal shows the last 200 lines, then every new line.
3. Press `Ctrl+C` in the terminal to stop. The terminal stays open for other commands.

## Good to know

- It goes on when the server starts a new log file with the same name (log rotation).
- With [Sudo Mode](edit-as-root.md), the terminal asks for the password, and then you can follow logs that only root may read.
- It needs SSH, so it is not available on FTP servers.

## See also

- [Large files](large-files.md)
- [Open a terminal](terminal.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
