import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { TerminalService } from './TerminalService';
import { quoteForAnyShell } from '../utils/remoteShell';
import { infoLog } from '../utils/diagnosticLog';
import { assertCapability } from '../utils/capabilityGuard';
import { isWindowsServer, powerShellCommand } from '../utils/windowsServer';
import { WINDOWS_LIVE_MONITOR } from './windowsSystem';
import { unlinked } from '../utils/notificationText';

/**
 * Live monitoring in a terminal: htop, top or a script. The Server Monitor itself is
 * MonitorPanel, which measures with the code in services/monitor.
 */
export class ServerMonitorService {
  private static _instance: ServerMonitorService;

  static getInstance(): ServerMonitorService {
    if (!ServerMonitorService._instance) {
      ServerMonitorService._instance = new ServerMonitorService();
    }
    return ServerMonitorService._instance;
  }

  /** Type the command of the live monitor into a terminal of a Windows server. */
  typeLiveMonitor(connection: SSHConnection, type: (line: string) => void): void {
    infoLog('server-monitor', 'windows-live', { host: connection.host.name });
    type(powerShellCommand(WINDOWS_LIVE_MONITOR));
  }

  /**
   * Open a live monitoring terminal with htop or top
   * LITE compliant: User triggers, user controls, user closes
   * Fallback chain: htop -> top -> watch-based script
   */
  async watchLiveTerminal(connection: SSHConnection): Promise<void> {
    assertCapability(connection, 'supportsShell');
    const terminalService = TerminalService.getInstance();

    try {
      // Create a terminal that will run htop or top
      const terminal = await terminalService.createTerminal(connection);

      // Fallback chain: htop -> top -> watch-based monitoring script
      // The script is formatted as a single line with proper semicolons.
      // It is typed into the login shell, which can be fish or csh, so sh runs it.
      const fallbackScript =
        'if command -v htop >/dev/null 2>&1; then htop; ' +
        'elif command -v top >/dev/null 2>&1; then top; ' +
        'else echo "Neither htop nor top found. Using basic monitoring..."; echo "Press Ctrl+C to exit"; ' +
        'while true; do clear; echo "=== Server Monitor ($(date)) ==="; echo ""; ' +
        'echo "=== UPTIME ==="; uptime 2>/dev/null || echo "N/A"; echo ""; ' +
        'echo "=== MEMORY ==="; free -h 2>/dev/null || cat /proc/meminfo 2>/dev/null | head -5; echo ""; ' +
        'echo "=== DISK ==="; df -h 2>/dev/null | grep -E "^/dev|Filesystem"; echo ""; ' +
        'echo "=== TOP PROCESSES (CPU) ==="; { ps aux --sort=-%cpu 2>/dev/null || ps aux; } | head -6; echo ""; ' +
        'echo "[Refreshing in 2s... Press Ctrl+C to exit]"; sleep 2; done; fi';

      // Small delay to ensure shell is ready
      setTimeout(() => {
        if (isWindowsServer(connection)) {
          this.typeLiveMonitor(connection, (line) => terminal.sendText(line));
          return;
        }
        terminal.sendText(`sh -c ${quoteForAnyShell(fallbackScript)}`);
      }, 500);

      vscode.window.setStatusBarMessage(
        `$(pulse) Live monitor opened for ${connection.host.name} - close terminal to stop`,
        5000
      );
    } catch (error) {
      vscode.window.showErrorMessage(unlinked(`Failed to open live monitor: ${(error as Error).message}`));
    }
  }
}
