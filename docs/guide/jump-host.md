# Go through a jump host

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Some servers can only be reached from another server, often called a jump host or bastion. SSH Lite logs in there first and goes on to the server you want.

![Adding a server that is behind a jump host](../images/guide/jump-host.gif)

## Steps

1. Add the jump host itself: click **+** (**Add SSH Host**) in the **Hosts** panel, and give it a user and password or key.
2. Click **+** again for the server behind it. Enter its name, its address as the jump host sees it, and its port.
3. When SSH Lite asks how to reach the server, choose **Through a jump host** and pick the jump host.
4. Connect as usual. SSH Lite logs in to the jump host first, if it is not connected already.

To change it later, right-click the server and choose **Set Connection Route...**. Its saved passwords, pinned folders and port forwards are kept.

## Good to know

- Files, terminals, search, monitoring and port forwards all work through the jump host. Nothing is installed on it.
- `ProxyJump` lines in `~/.ssh/config` work without any steps here.
- For several jump hosts in a row, choose **Type an address...** and separate them with commas, nearest first: `user@first,user@second:2222`. Without a user, SSH Lite takes the user of the server.
- Servers behind the same jump host share one login to it. It closes with the last of them.
- Two servers with the same internal address behind different jump hosts are two servers: each has its own passwords, backups and open files.

## If something goes wrong

- **The error names the jump host.** The login there failed, or it does not allow forwarding. Ask its administrator to set `AllowTcpForwarding` to `yes`.
- **The jump host is not found any more.** It was renamed or removed. SSH Lite tells you before you rename or remove a server that others go through, or change it to FTP. Set the route of those servers again.
- **The server comes from your SSH config file.** Change its `ProxyJump` line there, then click **Refresh Hosts**.

## See also

- [Connect through a proxy](proxy.md)
- [Add a server and connect](add-server.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
