# See what a server is doing

[All guides](../FEATURES.md) › [Watch and manage a server](../FEATURES.md#watch-and-manage-a-server)

One click measures the server and says in one sentence whether something is wrong.

![The monitor of one server](../images/guide/monitor.gif)

## Steps

1. Click the **Monitor Server** icon on a connected server.
2. Read the first line. It names the biggest problem, or says that nothing abnormal was found.
3. Click **CPU**, **Memory**, **Disk**, **Network** or **Services** to see what is behind the number.

## Good to know

- The server is measured once, which takes about a second. **Check again** measures it again.
- **Watch** repeats the check every 10, 30 or 60 seconds. It is off until you choose it, and it stops while the tab is hidden.
- Under **CPU** and **Memory**, **Stop…** ends a process. SSH Lite asks first.
- Under **Network**, **Show open ports** lists the ports that programs listen on. **Forward to this computer** opens one of them on your computer.
- Under **Services**, you see the services that failed, with **View log** and **Restart…**.
- What could not be measured is shown as unknown and named at the bottom of the page.
- Nothing is installed on the server.

## See also

- [Find out why a server is slow](diagnose.md)
- [Check all servers at once](monitor-all.md)
- [Find out what fills a disk](disk-space.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
