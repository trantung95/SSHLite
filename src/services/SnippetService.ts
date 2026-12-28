import * as vscode from 'vscode';

export interface Snippet {
  id: string;
  name: string;
  command: string;
  builtin?: boolean;
}

const STORAGE_KEY = 'sshLite.snippets';

/** Header plus the 10 highest rows of a ps column. Only GNU ps can sort, and busybox ps has no CPU or memory column. */
function topProcesses(column: number, busybox: string): string {
  return `if ps -A -o %cpu >/dev/null 2>&1; then ps -A -o pid,user,%cpu,%mem,comm | (read -r h; echo "$h"; sort -rn -k${column},${column} | head -10); else ${busybox}; fi`;
}

/** busybox shortens large sizes to "12m" or "1.5g", which sort -n would misplace. */
const BUSYBOX_TOP_MEMORY =
  'ps -o pid,user,rss,comm | (read -r h; echo "$h"; ' +
  `awk '{ m = 1; if ($3 ~ /m$/) m = 1024; if ($3 ~ /g$/) m = 1048576; print $3 * m "\t" $0 }' | sort -rn | head -10 | cut -f2-)`;

const BUILTIN_SNIPPETS: Snippet[] = [
  { id: 'builtin-disk-usage', name: 'Disk usage (df -h)', command: 'df -h', builtin: true },
  { id: 'builtin-top-cpu', name: 'Top 10 processes by CPU', command: topProcesses(3, 'top -b -n1 | head -14'), builtin: true },
  { id: 'builtin-top-mem', name: 'Top 10 processes by memory', command: topProcesses(4, BUSYBOX_TOP_MEMORY), builtin: true },
  {
    id: 'builtin-listening-ports',
    name: 'Listening ports (ss -tulnp)',
    // macOS and BSD: no ss, and their netstat has no -tulnp
    command: 'ss -tulnp 2>/dev/null || netstat -tulnp 2>/dev/null || netstat -an | grep -E "LISTEN|^udp"',
    builtin: true,
  },
  { id: 'builtin-kernel', name: 'Kernel / OS info', command: 'uname -a; cat /etc/os-release 2>/dev/null | head -5', builtin: true },
  { id: 'builtin-uptime', name: 'Uptime + load', command: 'uptime', builtin: true },
];

/** The same questions for a Windows server, in PowerShell. The numbers do not depend on its language. */
const WINDOWS_COMMANDS: Record<string, { name: string; command: string }> = {
  'builtin-disk-usage': {
    name: 'Disk usage',
    command: '[IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady } | Format-Table Name, VolumeLabel, ' +
      "@{n='SizeGB';e={[Math]::Round($_.TotalSize/1GB,1)}}, @{n='FreeGB';e={[Math]::Round($_.AvailableFreeSpace/1GB,1)}}, " +
      "@{n='Used%';e={[int](100-$_.AvailableFreeSpace*100/$_.TotalSize)}} -AutoSize",
  },
  'builtin-top-cpu': {
    name: 'Top 10 processes by CPU',
    // Windows only counts the time used so far, so measure for a second. 100% is one processor.
    command: "$q = 'select ProcessId,Name,KernelModeTime,UserModeTime from Win32_Process'; $before = @{}; $clock = [Diagnostics.Stopwatch]::StartNew(); " +
      'Get-CimInstance -Query $q | ForEach-Object { $before[$_.ProcessId] = $_.KernelModeTime + $_.UserModeTime }; Start-Sleep 1; $ticks = $clock.Elapsed.Ticks; ' +
      'Get-CimInstance -Query $q | Where-Object { $_.ProcessId -and $_.ProcessId -ne $PID } | ' +
      "Select-Object ProcessId, @{n='CPU%';e={[Math]::Round(($_.KernelModeTime + $_.UserModeTime - $before[$_.ProcessId]) * 100 / $ticks, 1)}}, Name | " +
      "Sort-Object 'CPU%' -Descending | Select-Object -First 10 | Format-Table -AutoSize",
  },
  'builtin-top-mem': {
    name: 'Top 10 processes by memory',
    command: "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 10 | Format-Table Id, @{n='MemoryMB';e={[int]($_.WorkingSet64/1MB)}}, ProcessName -AutoSize",
  },
  'builtin-listening-ports': {
    name: 'Listening ports (netstat -ano)',
    // The word for "listening" is translated; the other end 0.0.0.0:0 is not.
    command: "$names = @{}; Get-Process | ForEach-Object { $names[\"$($_.Id)\"] = $_.ProcessName }; " +
      "netstat -ano | Select-String '^\\s+(TCP\\s+\\S+\\s+\\S+:0|UDP)\\s' | ForEach-Object { $_.Line + '  ' + $names[($_.Line.Trim() -split '\\s+')[-1]] }",
  },
  'builtin-kernel': {
    name: 'Windows version',
    command: 'Get-CimInstance Win32_OperatingSystem | Format-List Caption, Version, OSArchitecture, CSName, InstallDate, LastBootUpTime',
  },
  'builtin-uptime': {
    name: 'Uptime + CPU use',
    command: "$up = [TimeSpan]::FromSeconds([Diagnostics.Stopwatch]::GetTimestamp() / [Diagnostics.Stopwatch]::Frequency); " +
      "\"up $($up.Days) days $($up.ToString('hh\\:mm'))\"; " +
      "\"CPU in use: $((Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average)%\"",
  },
};

export class SnippetService {
  private static _instance: SnippetService;
  private context: vscode.ExtensionContext | null = null;
  private localSnippets: Snippet[] = [];

  private constructor() {}

  static getInstance(): SnippetService {
    if (!SnippetService._instance) {
      SnippetService._instance = new SnippetService();
    }
    return SnippetService._instance;
  }

  initialize(context: vscode.ExtensionContext): void {
    this.context = context;
  }

  /** Read again every time: another VS Code window may have changed the list. */
  private get userSnippets(): Snippet[] {
    if (!this.context) { return this.localSnippets; }
    const stored = this.context.globalState.get<Snippet[]>(STORAGE_KEY, []);
    return Array.isArray(stored) ? stored.filter((s) => !s.builtin).map((s) => ({ ...s })) : [];
  }

  /** With `windows`, the built-in commands are PowerShell instead of sh. */
  getAll(windows = false): Snippet[] {
    const builtin = windows ? BUILTIN_SNIPPETS.map((s) => ({ ...s, ...WINDOWS_COMMANDS[s.id] })) : BUILTIN_SNIPPETS;
    return [...builtin, ...this.userSnippets];
  }

  getUserSnippets(): Snippet[] {
    return [...this.userSnippets];
  }

  findById(id: string): Snippet | undefined {
    return this.getAll().find((s) => s.id === id);
  }

  async add(name: string, command: string): Promise<Snippet> {
    const trimmedName = name.trim();
    const trimmedCmd = command.trim();
    if (!trimmedName || !trimmedCmd) {
      throw new Error('Snippet name and command are required');
    }
    const snippet: Snippet = {
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: trimmedName,
      command: trimmedCmd,
    };
    await this.persist([...this.userSnippets, snippet]);
    return snippet;
  }

  async rename(id: string, newName: string): Promise<boolean> {
    if (!newName.trim()) { throw new Error('Snippet name is required'); }
    const snippets = this.userSnippets;
    const snippet = snippets.find((s) => s.id === id);
    if (!snippet) { return false; }
    snippet.name = newName.trim();
    await this.persist(snippets);
    return true;
  }

  async update(id: string, newCommand: string): Promise<boolean> {
    if (!newCommand.trim()) { throw new Error('Snippet command is required'); }
    const snippets = this.userSnippets;
    const snippet = snippets.find((s) => s.id === id);
    if (!snippet) { return false; }
    snippet.command = newCommand.trim();
    await this.persist(snippets);
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const snippets = this.userSnippets;
    const remaining = snippets.filter((s) => s.id !== id);
    if (remaining.length === snippets.length) { return false; }
    await this.persist(remaining);
    return true;
  }

  private async persist(snippets: Snippet[]): Promise<void> {
    if (!this.context) { this.localSnippets = snippets; return; }
    await this.context.globalState.update(STORAGE_KEY, snippets);
  }
}
