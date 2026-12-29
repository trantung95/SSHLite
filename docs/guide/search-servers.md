# Search inside files

[All guides](../FEATURES.md) › [Search](../FEATURES.md#search)

One search box for all your servers.

![Searching file contents on three servers at once](../images/search.gif)

## Steps

1. Click **Advanced Search** in the **Remote Files** toolbar, or press `Ctrl+Shift+S` (macOS: `Cmd+Shift+S`) while that panel is active.
2. Choose the servers and folders to search.
3. Type the text and press Enter.
4. Click a result to open the file at that line.

## Good to know

- **Search Here** on a folder row searches only that folder.
- Buttons in the box match case, match whole words or use a regular expression. Below it you can include or exclude files.
- **Keep Results (Pin)** keeps a result tab while you run the next search.
- The number after **Workers** sets how many searches run side by side on that server (1 to 50).

## If something goes wrong

- **Results are missing.** The search stops at 2000 results and says so. Raise `sshLite.searchMaxResults`.
- **A folder is skipped.** `.git`, `node_modules` and similar folders are left out. Turn off `sshLite.searchUseDefaultExcludes` to include them.

## See also

- [Find files by name](find-files.md)
- [Filter files by name](filter-files.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
