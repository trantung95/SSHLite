# Add a server and connect

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Save a Secure Shell (SSH) server once, then connect with one click.

![Adding a server in the Hosts panel and connecting to it](../images/guide/add-host.gif)

## Steps

1. In the **Hosts** panel, click **+** (**Add SSH Host**).
2. Choose **SSH / SFTP**.
3. Enter a display name, the host name or IP address, and the port (22 unless your server uses another).
4. Choose **Directly**, unless the server is behind a [jump host](jump-host.md) or a [proxy](proxy.md).
5. Expand the new server and click **Add User...**.
6. Enter the user name, then choose **Password** or **Private Key (PEM)** and give it.
7. Click the user name to connect. The first time, check the fingerprint and click **Yes, Connect**.

## Good to know

- Servers in `~/.ssh/config` and in the files it includes are listed already. All keys named for a server are tried. `sshLite.sshConfigPath` points to another file.
- A server that you accepted in a terminal before is not asked about again: SSH Lite reads `~/.ssh/known_hosts`. It never changes that file.
- Passwords go into the secret store of your operating system.
- You can add several users to one server, and connect to many servers in one window.
- Keys can be RSA, Ed25519 or ECDSA, with or without a passphrase. An SSH agent works too.

## If something goes wrong

- **The server icon is orange.** The last attempt failed. Hover over the server to read the error.
- **The icon is yellow.** The connection dropped and SSH Lite is reconnecting.
- **The password changed.** Right-click the server and choose **Clear Saved Credentials**, then connect again.

## See also

- [Go through a jump host](jump-host.md)
- [Organize the server list](organize-servers.md)
- [FTP and FTPS servers](ftp.md)
- [Create and install an SSH key](ssh-keys.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
