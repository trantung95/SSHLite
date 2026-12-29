# Edit files on a server

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Files open in normal VS Code tabs. Saving uploads them.

![A file on a server is opened, edited and saved, and the web page changes](../images/demo.gif)

## Steps

1. Connect to a server. Its files appear in **Remote Files**.
2. Click folders to open them, and click a file to edit it.
3. Press `Ctrl+S` (macOS: `Cmd+S`). SSH Lite asks before it uploads.

## Good to know

- To upload without the question, turn off `sshLite.confirmUpload`.
- **View Changes** in that question shows your edit first. Save again to upload.
- Images open in the image viewer.
- **Reveal in File Tree** in the editor toolbar finds the current file in **Remote Files**.

## If something goes wrong

- **The save is refused.** Your account may not write that file. See [Edit files as root](edit-as-root.md).
- **The connection was lost.** Click **Reconnect to Server** in the editor toolbar.

## See also

- [Restore an earlier version](backups.md)
- [Large files](large-files.md)
- [Compare files](compare-files.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
