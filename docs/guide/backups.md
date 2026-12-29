# Restore an earlier version

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

SSH Lite keeps a copy on the server before you change a file.

![Editing a file and comparing it with its server backup](../images/guide/backups.gif)

## Steps

1. Right-click the file in **Remote Files** and choose **Show Server Backups**.
2. Choose a backup by its date.
3. Choose **View Diff** to compare, or **Restore** to put it back.

## Good to know

- For a deleted file, right-click the server and choose **View All Backups**.
- **Show File Backup History** lists your edits since VS Code started.
- `sshLite.maxBackupsPerFile` sets how many copies are kept (10 by default).

## If something goes wrong

- **The backups are gone.** They are under `/tmp`, which many servers clear when they restart.
- **There is no such entry.** FTP servers have no server backups.

## See also

- [Compare files](compare-files.md)
- [Create, rename, move and delete](manage-files.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
