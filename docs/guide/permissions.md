# Change permissions

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Choose who may read, change or run a file by ticking boxes, instead of typing `chmod`.

![Changing the permissions of a file](../images/guide/permissions.gif)

## Steps

1. Right-click a file or folder in **Remote Files** and choose **Change Permissions...**. Several items can be selected.
2. Tick what the owner, the group and everyone else may do. The title shows the result, such as `755`.
3. Press `Enter`.
4. For a folder, choose whether to change only the folder or everything in it too.

## Good to know

- With everything in a folder, files do not become programs: they get "run" only if they had it.
- Links in a folder are left alone.
- To change files of another user, turn on [Sudo Mode](edit-as-root.md) first.
- It works on FTP servers that support it. It does not work on Windows servers.

## If something goes wrong

- **Operation not permitted** means that the file belongs to another user.
- **The server shows ..., not ...** means that the server accepted the change but left out a part. Some FTP servers do this with *Set user*.

## See also

- [File properties](file-properties.md)
- [Edit files as root](edit-as-root.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
