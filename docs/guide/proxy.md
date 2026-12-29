# Connect through a proxy

[All guides](../FEATURES.md) › [Connect to servers](../FEATURES.md#connect)

Use this when your network lets SSH out only through a proxy server, or when a program such as `cloudflared` has to make the connection.

![Setting a proxy for a server](../images/guide/proxy.gif)

## A SOCKS5 or HTTP proxy

1. Right-click the server in the **Hosts** panel and choose **Set Connection Route...**. When you add a new server, SSH Lite asks the same question.
2. Choose **Through a proxy**.
3. Enter the address, such as `socks5://proxy.example.com:1080` or `http://user@proxy.example.com:3128`.
4. Connect. If the proxy needs a password, SSH Lite asks for it once and keeps it in the secret store of your operating system.

## A program that makes the connection

1. Right-click the server and choose **Set Connection Route...**, then **Through a proxy command**.
2. Enter the command. `%h` is the address of the server, `%p` its port and `%r` the user: `cloudflared access ssh --hostname %h`.
3. Connect. SSH Lite shows the command and asks before it runs it the first time. Click **Run** only if you know where it comes from.

## Good to know

- `ProxyCommand` lines in `~/.ssh/config` work too, with the same question.
- The proxy looks up the server name, so internal names work.
- If the proxy cannot be used, the connection fails. SSH Lite never falls back to a direct connection.
- A command is saved as you typed it, so do not put a password in it.
- The proxy password is not part of an export. **Clear Saved Credentials** on the server does not remove it either; a password that the proxy refuses is replaced.

## See also

- [Go through a jump host](jump-host.md)
- [Browse through a server](socks-proxy.md), for the other direction: your browser uses a server as its proxy
- [Import and export servers](import-export.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
