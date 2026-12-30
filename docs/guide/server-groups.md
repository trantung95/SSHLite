# Group servers and use a whole group

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Put servers into groups such as *Production* or *Customers*. Then run a command, or search in files, on all servers of a group at once.

![Moving servers to a group and running a command on the group](../images/guide/server-groups.gif)

## Make a group

1. In the **Hosts** panel, click a server. Hold `Ctrl` (macOS: `Cmd`) and click more servers to take several.
2. Right-click one of them and choose **Move to Group...**.
3. Choose **New group...** and type a name, or pick a group that exists.

To take a server out again, choose **Move to Group...** and then **No group**.

## Run a command on a group

1. Right-click the group and choose **Run Command on Group...**.
2. If some servers are not connected, choose whether SSH Lite connects them first or uses only the connected ones.
3. Enter the command, check the list of servers and click **Run**. The **Output** panel shows the result of each server, and which servers were left out.

## Search in a group

Right-click the group and choose **Search in Group...**. The search page opens with all servers of the group.

## Good to know

- Servers from `~/.ssh/config` and FTP servers can be in groups too. Commands run on SSH servers only.
- A server is in one group at most, with all its users.
- **Remove Group** removes only the group. Its servers stay in the list.
- **Cancel** stops waiting. A command that already started can go on running on the server, and the output says so.

## See also

- [Organize the server list](organize-servers.md)
- [Run a command on many servers](batch-commands.md)
- [Search inside files](search-servers.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
