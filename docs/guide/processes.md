# Find or stop a process

[All guides](../FEATURES.md) › [Watch and manage a server](../FEATURES.md#watch-and-manage-a-server)

Instead of `ps aux` and `kill`.

![Finding a process on a server](../images/guide/processes.gif)

## Steps

1. Right-click a connected server and choose **Show Remote Processes**.
2. Type part of the name. The list is sorted by processor use.
3. Choose the process, then **Kill**. Choose **Kill (sudo)** if it belongs to another user.

## Good to know

- SSH Lite sends SIGTERM, which lets the program close properly.

## See also

- [Manage services](services.md)
- [See what a server is doing](monitor.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
