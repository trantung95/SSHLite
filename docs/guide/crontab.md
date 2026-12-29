# Edit scheduled jobs

[All guides](../FEATURES.md) › [Watch and manage a server](../FEATURES.md#watch-and-manage-a-server)

Edit the crontab in an editor tab instead of `crontab -e`.

![Changing the time of a scheduled job](../images/guide/crontab.gif)

## Steps

1. Right-click a connected server and choose **Edit Remote Crontab**.
2. Change the lines.
3. Press `Ctrl+S` (macOS: `Cmd+S`), or click **Save Remote Crontab**.

## Good to know

- If the crontab changed on the server meanwhile, SSH Lite asks before it overwrites it.

## If something goes wrong

- **It does not save.** VS Code Auto Save is refused here on purpose. Save yourself.
- **The entry fails on Windows servers.** They have no crontab.

## See also

- [Manage services](services.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
