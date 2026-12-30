# Organize the server list

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Filter the list, group it, and mark the servers where you must be careful.

![Filtering the server list, changing the view and setting a tab label](../images/guide/organize-hosts.gif)

## Steps

1. Click **Filter Hosts** in the **Hosts** toolbar and type part of a name, address, user or group. Click **Clear Host Filter** to see everything again.
2. Click **View Hosts as List** for one flat list, or **View Hosts as Tree (group by protocol)** to divide it into SSH and FTP. Your own [server groups](server-groups.md) stay in both.
3. Right-click a server and choose **Set Tab Label**. Type a short label such as `PRD`. It is shown on the editor tabs of files from that server.

## Good to know

- The same menu has **Edit Host**, **Rename Host**, **Copy Host** and **Remove Host**.
- A server that is only in `~/.ssh/config` is changed in that file, so it does not have the edit entries.

## See also

- [Add a server and connect](add-server.md)
- [Group servers and use a whole group](server-groups.md)
- [Import and export servers](import-export.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
