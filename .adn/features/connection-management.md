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
```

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
1. On 'keyboard-interactive' / hostVerify callback:
2. Check globalState for stored fingerprint
3. If new host: prompt user to accept
4. If fingerprint changed: warn user (possible MITM)
5. Store accepted fingerprint in globalState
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

## User Actions

| Action | Primitives | Notes |
|---|---|---|
| Connect to host | connect | |
| Disconnect | disconnect | |
| Save credential | saveCredential | |
| Delete credential | deleteCredential | |
| Look up credential | retrieveCredential | |
