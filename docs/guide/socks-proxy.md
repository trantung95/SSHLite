# Browse through a server

[All guides](../FEATURES.md) › [Port forwarding](../FEATURES.md#port-forwarding)

One local port reaches everything that the server can reach. Use it for several internal web pages, instead of one forward for each.

![Opening an internal page through the proxy](../images/guide/socks-proxy.gif)

## Steps

1. In the **Port Forwards** panel, click **Create Port Forward**.
2. Choose **Browse through this server (SOCKS proxy)**, then the server.
3. Enter the port on your computer, or keep `1080`.
4. In your browser or program, set the SOCKS proxy to `localhost` with that port. In Firefox, also turn on **Proxy DNS when using SOCKS v5**.

## Good to know

- Names are looked up by the server, so internal names work.
- Only programs on your computer can use the proxy. It needs no login.
- It works with SOCKS5, SOCKS4 and SOCKS4a. The rule is saved and starts again each time you connect.

## See also

- [Forward a port](port-forwarding.md)
- [Let a server reach your computer](reverse-forwarding.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
