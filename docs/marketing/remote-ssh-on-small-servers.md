# Editing files on a small server from VS Code, without VS Code Server

*Disclosure: I am the author of SSH Lite, one of the two tools compared here. It is free and open source (Apache 2.0).*

Remote-SSH is the first thing to try when you want to work on a server from VS Code. It is made by Microsoft and gives you the full editor experience. This post is about the servers where it does not fit.

## What Remote-SSH needs

Remote-SSH installs VS Code Server on the remote machine and runs your extensions there. That is why it feels local, and also why it has requirements. From the [official documentation](https://code.visualstudio.com/docs/remote/ssh):

- 1 GB of RAM is required on the remote host. At least 2 GB and a 2-core CPU is recommended.
- Alpine Linux and other Linux hosts not based on glibc (the GNU C library) are not supported.
- The [Linux prerequisites](https://code.visualstudio.com/docs/remote/linux) ask for kernel 4.18 or later and glibc 2.28 or later, which rules out some older systems.

So a 512 MB virtual private server, an Alpine box or an old distribution is outside what it supports.

## What SSH Lite does instead

SSH Lite runs only on your own computer. It connects over plain SSH and SFTP (SSH File Transfer Protocol), and opens remote files in your local editor. It does not install anything on the server. When you search or open the process list, it runs ordinary commands there, the same way you would in a terminal.

It also connects to FTP (File Transfer Protocol) and FTPS servers, for files only.

## Side by side

| | SSH Lite | Remote-SSH |
|---|---|---|
| Installed on the server | Nothing | VS Code Server |
| Documented minimum RAM on the server | None | 1 GB, 2 GB recommended |
| Alpine Linux as an SSH host | Works | Not supported |
| Several servers in one window | Yes | One host per window |
| FTP and FTPS | Files only | No |
| Processes, services and cron by clicking | Yes | Through the terminal |
| Extensions running on the server | **No** | **Yes** |
| Language features across the whole remote project | **No** | **Yes** |
| Debugging on the server | **No** | **Yes** |

## Which one to use

**Use Remote-SSH** if you develop on the server: you need code completion across the project, a debugger or extensions that run next to the code, and the machine has the memory for it.

**Use SSH Lite** if you look after servers: change a config file, read a log, restart a service, search several machines, or move files. Also use it when the server is too small or too old for VS Code Server, or when you are not allowed to install anything on it.

You can use both. SSH Lite keeps running on your own computer even while a Remote-SSH window is open.

## Try it

Search for "SSH Lite" in the Extensions view. It is listed there as **SSH**, by hybr8. Or run:

```bash
code --install-extension hybr8.ssh-lite
```

- [Marketplace](https://marketplace.visualstudio.com/items?itemName=hybr8.ssh-lite)
- [Source code and issues](https://github.com/trantung95/SSHLite)

If it fails on your server, please open an issue and say which system it runs. Small and unusual servers are the ones I most want to hear about.
