# Find out why a server is slow

[All guides](../FEATURES.md) › [Watch and manage a server](../FEATURES.md#watch-and-manage-a-server)

The monitor names the cause: processor, memory, disk, or a service that failed.

![Finding the process that uses the processor](../images/guide/diagnose.gif)

## Steps

1. Click the **Monitor Server** icon on the slow server.
2. Read the first line, for example **This container is hitting its CPU limit** or **CPU is the bottleneck right now**. The line below it names the process.
3. Look at the list under the five rows. The busiest process is at the top.
4. Click **Stop…** next to a process to end it.

## Good to know

- **CPU now** is what a process used during the check, in processor cores. `ps aux` shows the average since the process started, so a process that is busy only now looks idle there.
- If the slowness comes and goes, choose **Every 10 s** next to **Watch** and wait for it.
- **Open htop in a terminal** opens a live list of processes. If the server has no `htop`, SSH Lite uses `top`.

## See also

- [See what a server is doing](monitor.md)
- [Find or stop a process](processes.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
