# FTP and FTPS servers

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Use the same file tree for File Transfer Protocol (FTP) servers.

![Adding an FTP server and connecting to it](../images/guide/add-ftp.gif)

## Steps

1. In the **Hosts** panel, click **+** and choose **FTP / FTPS**.
2. Enter a name, the address and the port (21 is usual).
3. Choose **Plain FTP**, or **FTPS (explicit TLS)** for an encrypted connection.
4. Expand the server, click **Add User...**, and enter the user name and password.
5. Click the user name to connect.

## Good to know

- **Anonymous login:** right-click the server, choose **Edit Host**, and choose **Anonymous** at the login question.
- You can browse, edit, upload, download, move, copy and delete files, and [change permissions](permissions.md) if the server supports it.
- FTP has no shell. Terminals, search, the monitor, **Filter by Name**, properties, server backups, archives, **Follow Log** and port forwarding need SSH.

## If something goes wrong

- **Deleted files cannot be restored.** SSH Lite cannot make backups on an FTP server, and the delete question says so. Download a copy first.
- **The certificate is refused.** For a server you trust that has a self-signed certificate, turn off `sshLite.ftpRejectUnauthorized`.

## See also

- [Add a server and connect](add-server.md)
- [Edit files on a server](edit-files.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
