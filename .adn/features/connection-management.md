# Connection Management

Covers `ConnectionManager`, `SSHConnection`, auto-reconnect, credential flow, and host key verification.

---

## ConnectionManager (`src/connection/ConnectionManager.ts`)

Singleton that orchestrates multiple SSH connections with auto-reconnect.

### State

```typescript
private _connections: Map<string, SSHConnection>;           // Active connections
private _disconnectedConnections: Map<string, DisconnectedConnectionInfo>;  // For reconnect
private _activeReconnectAttempts: Set<string>;              // Prevent duplicate reconnects
```

### Events

| Event | Fires When | Subscribers |
|-------|-----------|-------------|
| `onDidChangeConnections` | Connection added/removed/state changed | HostTreeProvider, FileTreeProvider, SearchPanel |
| `onConnectionStateChange` | Connection state transitions | FileTreeProvider (cache clear), extension.ts |
| `onReconnecting` | Reconnect attempt starts/stops | HostTreeProvider (status display) |

### Connection Flow

```
connect(host) or connectWithCredential(host, credential)
  │
  ├─ Check existing: if connected, return existing
  ├─ Create SSHConnection
  ├─ Subscribe to onStateChange
  ├─ Store in _connections Map
  ├─ Track in ActivityService
  ├─ await connection.connect()
  ├─ Set context: sshLite.hasConnections = true
  └─ Return connection
```

### Connection ID Format

```
${host}:${port}:${username}
// Example: "192.168.1.100:22:root"
via=${route}/${host}:${port}:${username}   // behind a jump host, proxy or proxy command
```

The same internal address behind two jump hosts is two servers. Without the route in the id they would share saved passwords, accepted host keys, backups and open files. A direct connection keeps the id it had before routes existed. Only `buildHostId()`, `buildServerKey()` and `parseHostId()` in `src/utils/hostId.ts` may build or read an id.

This ID is used as the Map key and throughout the codebase for identifying connections.

---

## Auto-Reconnect State Machine

```
Connected
    │ (unexpected disconnect)
    ▼
Was it ever connected? NO → no reconnect: the first login failed and the user sees the error
    │ YES
    ▼
Check isManualDisconnect?
    │
    ├─ YES → Clean up: remove from _connections + _disconnectedConnections
    │
    └─ NO → Check reconnectTimer exists?
         │
         ├─ YES → Skip (already reconnecting)
         │
         └─ NO → Start reconnect timer (3 second interval)
              │
              ▼
         Reconnecting (attempt N)
              │
              ├─ AuthenticationError → STOP reconnect (prevent lockout)
              │    └─ isNonRecoverableError() returns true
              │
              ├─ ConnectionError → RETRY (network may come back)
              │
              └─ Success → Restore state, fire events
```

**Key constants**:
- `RECONNECT_INTERVAL_MS = 3000` (3 seconds between attempts)
- `MAX_RECONNECT_ATTEMPTS = 0` (unlimited retries)

**Non-recoverable errors** (stop reconnect):
- Authentication failures (auth failed, permission denied, publickey, invalid username)
- Invalid host configuration
- DNS resolution failures (ENOTFOUND, getaddrinfo)
- A host key the user did not accept (`Host denied`)

**One connect per account**: `connect()` and `connectWithCredential()` share `openConnection()`; a second request for the same connection id waits for the running one (`_pendingConnects`). `disconnect()` takes effect at once: it removes the connection, ends a pending login (error code `CANCELLED`, not shown to the user) and destroys the socket of a server that does not answer. Late events of the old connection are ignored.

---

## SSHConnection (`src/connection/SSHConnection.ts`)

Wraps ssh2 `Client` for SSH operations and `SFTPWrapper` for file operations.

### Connect Sequence

```
1. Get credentials (from CredentialService or prompt user)
2. Create ssh2 Client
3. Set up host key verification (globalState fingerprint check)
4. Client.connect({
     host, port, username,
     password or privateKey,
     readyTimeout: 30000,
     keepaliveInterval: 30000
   })
5. On 'ready':
   a. Set state = Connected
   b. Detect server capabilities (OS, file watchers)
   c. Initialize SFTP subsystem
6. On 'error': Handle → set Error/Disconnected state
```

### Server Capabilities Detection

Runs on first connect to detect what the remote server supports:

```typescript
interface ServerCapabilities {
  os: 'linux' | 'darwin' | 'unknown';
  hasInotifywait: boolean;   // Linux file watcher
  hasFswatch: boolean;       // macOS file watcher
  watchMethod: 'inotifywait' | 'fswatch' | 'poll';
}
```

Detection commands:
- `uname -s` → OS type
- `which inotifywait` → Linux watcher
- `which fswatch` → macOS watcher

### Host Key Verification

Uses `vscode.Memento` (globalState) to store known host fingerprints:

```
1. Look the key up in ~/.ssh/known_hosts (knownHostsFile.ts, read only, never written)
2. Marked @revoked there: refuse, no question
3. The key accepted in SSH Lite before (globalState): connect
4. Another key accepted before: warn (possible man in the middle), also when known_hosts lists the new key
5. Nothing accepted before and listed in known_hosts: store in globalState and connect, no question.
   Another key of the same type listed: warn
6. Otherwise ask, and say so when known_hosts has another type of key or could not be read
```

**Critical**: `setGlobalState()` MUST be called in extension.ts before any connections, or host verification silently fails.

### File Operations

| Method | Implementation |
|--------|---------------|
| `listFiles(path)` | SFTP `readdir()`; in Sudo Mode a refused folder is listed with `sudo stat` |
| `readFile(path)` | SFTP `readFile()` → Buffer |
| `writeFile(path, content)` | SFTP `writeFile()` |
| `deleteFile(path)` | SFTP `unlink()` or `rmdir()` |
| `mkdir(path)` | SFTP `mkdir()` |
| `stat(path)` | SFTP `stat()` → IRemoteFile |
| `exec(command)` | SSH exec → stdout string; the input of the command is closed |
| `shell()` | SSH shell → ClientChannel (for terminals) |

### SSH Command Logging

ALL SSH commands logged to "SSH Lite" output channel:
```
[2026-02-09T10:15:32.123Z] [SSH 192.168.1.100] $ ls -la /home/user
[2026-02-09T10:15:32.456Z] [SFTP 192.168.1.100] READ: /home/user/config.json (2.1 KB)
```

---

## Credential Flow

```
User connects
  │
  ├─ Has SavedCredential? → Use stored password/key
  │   └─ CredentialService.getCredentialSecret(hostId, credentialId)
  │
  ├─ Has privateKeyPath in IHostConfig? → Use SSH key
  │   └─ Read key file, prompt for passphrase if encrypted
  │
  └─ Neither: the server decides which methods it takes, in this order (`SSHConnection.loginOrder`)
      ├─ Saved password
      ├─ SSH agent (SSH_AUTH_SOCK, or the Windows OpenSSH agent pipe)
      ├─ Default keys in ~/.ssh, asking for a passphrase only if the agent does not hold the key
      ├─ Password question, then the offer to save it
      └─ Keyboard-interactive
```

- Passwords and key passphrases are separate (`CredentialService.PASSPHRASE_ID`); a passphrase is never sent to the server. Version 1.0.7 and older kept a passphrase in the place of the password: `savedPassphrase()` moves it once it has opened a key.
- What the user has to be asked for (the passphrase of a default key, then the password) is asked during the login, after the server has refused what is saved (`loginOrder()`).
- A server that wants a key and then a password refuses the saved password at first; it is sent again after the key was accepted.
- Every login question closes when its login ends (`_questions`, a cancellation token). The next question waits for it, so a question without the token blocks all later logins.
- A rejected login removes only the password that was rejected (`forgetRejectedPassword`). A background reconnect removes nothing (`keepSavedPassword`).
- Keyboard-interactive: only a question for the password is answered with it; any other question, such as a one-time code, is shown to the user.
- A server that hangs up after too many tries (`MaxAuthTries`, often because the agent holds many keys) gets one more login, with only the keys not tried yet and the password.
- A saved password is removed only if the server was sent it and takes passwords. An FTP server that refuses the user name has not seen it.
- Login questions go through `src/utils/loginQuestions.ts`, one at a time: VS Code closes an open input box when a second one opens, which looks like Escape. The question of a login that ended is closed.
- Closing the question of a background reconnect stops that reconnect, with a message.

After successful connect with credential, `DisconnectedConnectionInfo` stores the credential for auto-reconnect.

## Routes: jump hosts, proxies and proxy commands

A host has at most one of `proxyJump`, `proxyUrl` and `proxyCommand` (`IHostRoute`); `routeFields()` picks it. `prepareRoute()` in `src/connection/route.ts` gives `SSHConnection` a stream to the server, which ssh2 takes as `sock`.

| File | Content |
|---|---|
| `src/connection/route.ts` | Picks the way, asks for proxy passwords, asks before a proxy command runs |
| `src/connection/jumpHosts.ts` | Finds jump hosts by name or address, detects loops, shares one login per jump host |
| `src/connection/proxyHandshake.ts` | SOCKS5 and HTTP CONNECT |
| `src/connection/proxyCommand.ts` | Fills in `%h %p %r %n %%`, runs the program, ends its whole process tree |
| `src/connection/routeErrors.ts` | Errors of the way, kept apart from errors of the server |
| `src/commands/connectionRoute.ts` | The questions of Add Host and **Set Connection Route...** |
| `src/services/sshConfigFiles.ts` | `Include`, and the raw text of `ProxyCommand` |

Rules that must stay true:

- A route that cannot be used fails. It never becomes a direct connection.
- A route error says nothing about the login of the server, so it never removes a saved password of the server (`isRouteError`). A permanent one stops the reconnect (`isPermanentRouteError`).
- A jump host given by address only gets the password saved for that jump host, never the one of a server with the same address behind another route.
- A proxy command is approved once per command as typed. Values are put in only if they hold no character that a shell gives a meaning to, and never in the place of a program name.
- Proxy passwords live in `CredentialService` under the name of the proxy. They are never in settings, logs or exports.
- `Match exec` runs its command as often as before `Include` was supported. An `Include` inside such a block is not followed.

Known limits:

- A host of the SSH config file with a jump host or proxy command has a new id since routes exist, so its saved password is asked for once more.
- Renaming a host breaks the routes that use its name; the error says which one.
- **Clear Saved Credentials** keeps the password of the proxy.
- A host of `~/.ssh/config` with `ProxyJump` or `ProxyCommand` has a new id since routes exist. Passwords, pinned folders and forward rules saved before under the plain address are not carried over: the same address behind two jump hosts can be two servers, so copying them could give one server the password of another.
- When a jump host or proxy only signals the end of its data, the connection is closed at once (`end`). A proxy command that keeps running after the server is gone is noticed by the keepalive only, as with OpenSSH.
- `/etc/ssh/ssh_known_hosts` and certificate authorities (`@cert-authority`) are not used.
- Editor tabs of two servers with the same name show the same label.

## User Actions

| Action | Primitives | Notes |
|---|---|---|
| Connect to host | connect | |
| Set the connection route | disconnect | Disconnects first, with a question; moves passwords, pinned folders and port forwards to the new id |
| Disconnect | disconnect | |
| Save credential | saveCredential | |
| Delete credential | deleteCredential | |
| Look up credential | retrieveCredential | |
