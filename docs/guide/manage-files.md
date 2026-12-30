# Create, rename, move and delete

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Everything is in the right-click menu of **Remote Files**.

![Creating a file, renaming it and deleting it](../images/guide/manage-files.gif)

## Steps

1. Right-click a folder and choose **New File** or **New Folder**.
2. To rename, select the item and press `F2`, or choose **Rename**.
3. To move, drag it to another folder, or choose **Move To...** and enter the full path.
4. To delete, choose **Delete**. **Delete with Backup** keeps a copy on the server; **Delete Permanently** does not.

## Good to know

- Select several items with `Ctrl` or `Shift` to move or delete them together.
- Dragging has no question. If the name exists already, the moved item is renamed to "name (copy)".
- You can drag to another server too.

## If something goes wrong

- **There is no Delete with Backup.** SSH Lite cannot make backups on FTP servers, so the only choice there is **Delete Permanently**.

## See also

- [Copy between folders and servers](copy-between-servers.md)
- [Change permissions](permissions.md)
- [Restore an earlier version](backups.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
