# Create and install an SSH key

[All guides](../FEATURES.md) › [Keys, snippets and scripts](../FEATURES.md#keys-snippets-and-scripts)

Create a key pair and put the public key on a server.

![Creating a key and installing it on a server](../images/guide/ssh-key.gif)

## Steps

1. Open the Command Palette (`Ctrl+Shift+P`, macOS: `Cmd+Shift+P`) and run **SSH Tools: Generate SSH Key**.
2. Choose the type (**ed25519** is a good default), a comment, the file and an optional passphrase.
3. Right-click a connected server, choose **Push Public Key to Host** and pick the `.pub` file.
4. Right-click the server, choose **Edit Host** and choose the private key.

## Good to know

- Without the last step, SSH Lite keeps using your password.
- Keep the file without `.pub` to yourself.

## See also

- [Add a server and connect](add-server.md)

---

[Find another guide](../FEATURES.md) · [All commands](../COMMANDS.md) · [Report a problem](https://github.com/trantung95/SSHLite/issues)
