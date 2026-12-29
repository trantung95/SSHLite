# Background work and clean-up

[All guides](../FEATURES.md) › [Activity and extras](../FEATURES.md#activity-and-audit-log)

SSH Lite installs nothing on the server. These settings control what it does while you are connected.

## Steps

1. To stop the refresh of the file tree (every 10 seconds), set `sshLite.treeRefreshIntervalSeconds` to 0.
2. To stop the refresh of open files (every 3 seconds), set `sshLite.fileRefreshIntervalSeconds` to 0.
3. To stop loading nearby folders ahead of time, turn off `sshLite.enablePreloading`.
4. To clear temporary files and the cache on your computer, open the **...** menu of **Remote Files**.

## Good to know

- The file you are editing is also watched for changes: with `inotifywait` or `fswatch` if the server has one, otherwise by a check every second.
- `sshLite.maxChannelsPerServer` limits how many requests run at once.
- For a problem report, turn on `sshLite.diagnosticLogging` and copy the **SSH Lite** output.

## See also

- [Activity and audit log](activity-log.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
