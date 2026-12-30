# Forward a port

[All guides](../FEATURES.md) › [Port forwarding](../FEATURES.md#port-forwarding)

A port on the server appears as `localhost` on your computer.

![Forwarding a port, opening the web app and stopping the forward](../images/guide/port-forward.gif)

## Steps

1. In the **Port Forwards** panel, click **Create Port Forward**.
2. Choose **Open a server port on this computer**, then the server.
3. Enter the port of the service, then the host. Keep `localhost` when the service runs on that server.
4. Enter the port on your computer, and open `localhost` with that port.

## Good to know

- The rule is saved and starts again each time you connect, also when you had stopped it.
- To remove it, stop it first and then click **Delete Saved Rule Permanently**.

## If something goes wrong

- **Restore failed** on the row means that the port is already used on your computer. Stop the other program, or create a forward with another port.

## See also

- [Let a server reach your computer](reverse-forwarding.md)
- [Browse through a server](socks-proxy.md)
- [Open a terminal](terminal.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
