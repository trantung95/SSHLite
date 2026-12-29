# Upload and download

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Move files and whole folders between your computer and a server.

![Uploading several files into a folder and downloading one again](../images/guide/upload-download.gif)

## Upload

1. Drag files or folders from your computer, or from the **Explorer** of VS Code, onto a folder or a server in **Remote Files**.
2. Or right-click a folder, choose **Upload Files...** or **Upload Folders...**, and pick one or more.
3. If some of them exist on the server, choose **Overwrite All** or **Skip Existing**.

## Download

Right-click a file or folder, choose **Download File** and pick where to save it.

## Good to know

- Overwriting replaces the files on the server and cannot be undone. No backup is made.
- A file appears under its name only when it is complete. If you cancel or the connection is lost, the old file is still there. Files with hard links or access control lists, and on FTP links and files of another owner, are the exception: they are written directly, and the message says so if one was left incomplete.
- When some files fail, the message says how many. **Show List** names each one with the reason.
- A file that is replaced keeps its owner and permissions. If the server does not allow that, SSH Lite tells you.
- With [Sudo Mode](edit-as-root.md) you can upload to folders that only root may write.

## See also

- [Copy between folders and servers](copy-between-servers.md)
- [Change permissions](permissions.md)
- [Compress and extract](archives.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
