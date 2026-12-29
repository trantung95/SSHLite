# Large files

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Read the end of a big log without waiting for all of it.

## Steps

1. Click the file. From 1 MB, a text file shows its last lines at once while the rest downloads.
2. From 100 MB (`sshLite.largeFileSizeThreshold`), choose **Download in Background**, **Preview First Lines**, **Download to Disk** or **View with tail/head**.

## Good to know

- `sshLite.progressivePreviewLines` sets how many lines the preview shows (1000 by default).
- New lines are added to the preview while it is open. `sshLite.progressiveTailFollow` turns that off.
- The preview needs an SSH server and a text file.

## See also

- [Edit files on a server](edit-files.md)
- [Follow a log](follow-log.md)
- [Open a terminal](terminal.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
