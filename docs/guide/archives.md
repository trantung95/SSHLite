# Compress and extract

[All guides](../FEATURES.md) › [Browse and edit files](../FEATURES.md#browse-and-edit-files)

Pack or unpack files on the server itself. Nothing is downloaded.

![Compressing a folder and extracting it again](../images/guide/archives.gif)

## Compress

1. Right-click a file or folder in **Remote Files** and choose **Compress...**. Several items of one folder can be selected.
2. Choose `.tar.gz` or `.zip`. If the server has only one of them, there is no question.
3. Enter the name of the archive.

## Extract

Right-click the archive and choose **Extract Here**. The files go into a new folder with the name of the archive. If that name is taken, the new folder gets a number, such as `photos (2)`.

## Good to know

- **Extract Here** knows `.tar`, `.tar.gz`, `.tgz`, `.tar.bz2`, `.tar.xz`, `.zip` and `.gz`.
- Nothing is overwritten, and **Cancel** leaves nothing behind.
- If one file or folder cannot be read, no archive is made, so that you do not trust an incomplete one.
- A `.zip` cannot hold pipes, sockets and devices. They are left out, and the message names them.
- It needs SSH. FTP servers cannot do it.
- On a Windows server, links, and names that Windows cannot store, are left out. The message names them. Zip files with a password are refused.

## If something goes wrong

- **This needs the program "unzip"** (or another name): install it on the server. A Windows server only needs a program, `tar.exe`, for `.tar.bz2` and `.tar.xz`; Windows has it since Windows 10.

## See also

- [Upload and download](upload-download.md)
- [Restore an earlier version](backups.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
