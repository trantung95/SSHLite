# Import from PuTTY, WinSCP or FileZilla

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Take over the servers that you saved in another program, instead of typing them again.

![Importing sites from FileZilla](../images/guide/import-programs.gif)

## Steps

1. In the **Hosts** toolbar, open **Import / Export / Sync** and choose **Import from PuTTY, WinSCP or FileZilla...**.
2. Choose the program. If its connections are found on this computer, pick them. Otherwise choose a file:

   | Program | File |
   |---|---|
   | PuTTY | A registry export (`.reg`), or session files on Linux and macOS |
   | WinSCP | `WinSCP.ini`, or a registry export (`.reg`) |
   | FileZilla | `sitemanager.xml`, or a file from **File › Export** |

3. A page lists what was found. Untick what you do not want, then click **Import selected**.

## Good to know

- Passwords are not imported. You enter them when you first connect.
- Folders become [server groups](server-groups.md). Jump hosts, tunnels and proxies are taken over as the [route](jump-host.md) of the server.
- PuTTY key files (`.ppk`) of version 2 and 3 work as they are, with or without a passphrase. A version 3 key with a passphrase takes one to three seconds to open.
- A jump host that has its own key file is added to your list as a server of its own.
- The page says what was left out and why, for example Telnet sessions or FTPS on its own port, which SSH Lite does not support. It also names settings that are not taken over, such as port forwardings and start folders.
- A server that you already have keeps your version and its group unless you choose the other one. If you choose it and it has a key file, SSH Lite logs in with that key from then on.
- If a session runs a program to connect, the page shows the command. It is imported as it is, also with a password typed in it. Import it only if you know it.

## See also

- [Import and export servers](import-export.md)
- [Add a server and connect](add-server.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
