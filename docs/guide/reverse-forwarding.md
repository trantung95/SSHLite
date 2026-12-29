# Let a server reach your computer

[All guides](../FEATURES.md) › [Port forwarding](../FEATURES.md#port-forwarding)

A port on your computer appears as `localhost` on the server. Use it to try a webhook or show a web app that runs on your computer.

![A server opening a web app that runs on this computer](../images/guide/reverse-forward.gif)

## Steps

1. In the **Port Forwards** panel, click **Create Port Forward**.
2. Choose **Let the server reach a port on this computer**, then the server.
3. Enter the port of the program on your computer, then its host. Keep `localhost` when it runs on your computer.
4. Enter the port to open on the server. Programs there connect to `localhost` with that port.

## Good to know

- Only programs on the server itself can use the port. If the server is set to `GatewayPorts yes`, other computers on its network can too.
- The rule is saved and starts again each time you connect. **Stop** closes the port on the server.

## If something goes wrong

- **The server refused to open port ...** means that the port is used there, that forwarding is turned off on the server (`AllowTcpForwarding`), or that the port is below 1024 and you are not root (Windows servers do not have this limit).

## See also

- [Forward a port](port-forwarding.md)
- [Browse through a server](socks-proxy.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
