# Edit files as root

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Use `sudo` for files that belong to root, without a terminal.

![Turning on Sudo Mode for a server](../images/guide/sudo.gif)

## Steps

1. Right-click a connected server in the **Hosts** panel and choose **Enable Sudo Mode**.
2. Enter your `sudo` password. The server is now marked **(sudo)**.
3. Open and save files as usual. SSH Lite uses `sudo` when your account may not write them.
4. To turn it off, right-click the server and choose **Disable Sudo Mode**.

## Good to know

- To create a file owned by root, right-click a folder in **Remote Files** and choose **New File as Root…**. It can ask for the password again; turn on `sshLite.cacheSudoPassword` to keep it in memory until VS Code closes.
- Without Sudo Mode, a refused save offers to use `sudo` for that one file.
- This works on servers that have `sudo`, not on Windows or FTP servers.

## See also

- [Edit files on a server](edit-files.md)
- [Create, rename, move and delete](manage-files.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
