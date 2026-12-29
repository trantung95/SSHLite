import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { SystemToolsService, ProcessEntry, ServiceEntry } from '../services/SystemToolsService';
import { ToolsContext, pickConnection } from './sshToolsCommands';
import { isWindowsServer } from '../utils/windowsServer';
import { unlinked } from '../utils/notificationText';

export function registerProcessAndServiceCommands(ctx: ToolsContext): vscode.Disposable[] {
  const { log, logResult, outputChannel } = ctx;

  const procCmd = vscode.commands.registerCommand('sshLite.showRemoteProcesses', async (preConn?: SSHConnection) => {
    const connection = await pickConnection('Pick host to view processes', preConn);
    if (!connection) { return; }
    log('showRemoteProcesses', connection.host.name);
    try {
      const procs = await SystemToolsService.getInstance().listProcesses(connection, 100);
      if (procs.length === 0) {
        vscode.window.showInformationMessage(unlinked(`No processes returned from ${connection.host.name}`));
        return;
      }
      const windows = isWindowsServer(connection);
      const items = procs.map((p: ProcessEntry) => ({
        label: `$(process) ${p.command}`,
        description: `PID ${p.pid}`,
        detail: windows
          ? `user=${p.user || 'not available'}  cpu=${p.cpuKnown ? `${p.cpu}%` : 'not available'}  mem=${p.mem}%`
          : p.cpuKnown === false ? `user=${p.user}` : `user=${p.user}  cpu=${p.cpu}%  mem=${p.mem}%`,
        proc: p,
      }));
      const pick = await vscode.window.showQuickPick(items, {
        placeHolder: procs[0].cpuKnown === false
          ? `Processes on ${connection.host.name} (${procs.length}, not sorted by CPU: this server does not report it) — pick one to kill`
          : `Processes on ${connection.host.name} (top ${procs.length} by CPU) — pick one to kill`,
        matchOnDescription: true,
        matchOnDetail: true,
      });
      if (!pick) { return; }
      const action = windows
        ? await vscode.window.showWarningMessage(
          `End PID ${pick.proc.pid} (${pick.proc.command}) on ${connection.host.name}?`,
          { modal: true, detail: 'Windows ends it at once: the program cannot save anything first.' },
          'Kill'
        )
        : await vscode.window.showWarningMessage(
          `Send SIGTERM to PID ${pick.proc.pid} (${pick.proc.command}) on ${connection.host.name}?`,
          { modal: true },
          'Kill', 'Kill (sudo)'
        );
      if (!action) { return; }
      await SystemToolsService.getInstance().killProcess(connection, pick.proc.pid, action === 'Kill (sudo)');
      vscode.window.setStatusBarMessage(`$(check) ${windows ? 'Ended' : 'Sent SIGTERM to'} PID ${pick.proc.pid}`, 3000);
      logResult('showRemoteProcesses', true, `killed ${pick.proc.pid}`);
    } catch (err) {
      if ((err as Error).name === 'SudoCancelledError') { logResult('showRemoteProcesses', false, 'sudo cancelled'); return; }
      logResult('showRemoteProcesses', false, (err as Error).message);
      vscode.window.showErrorMessage(unlinked(`Process viewer failed: ${(err as Error).message}`));
    }
  });

  const svcCmd = vscode.commands.registerCommand('sshLite.manageRemoteService', async (preConn?: SSHConnection) => {
    const connection = await pickConnection('Pick host to manage services', preConn);
    if (!connection) { return; }
    log('manageRemoteService', connection.host.name);
    try {
      const services = await SystemToolsService.getInstance().listServices(connection);
      if (services.length === 0) {
        vscode.window.showInformationMessage(unlinked(`No ${isWindowsServer(connection) ? '' : 'systemd '}services found on ${connection.host.name}`));
        return;
      }
      const pickedService = await vscode.window.showQuickPick(
        services.map((s: ServiceEntry) => ({
          label: s.name,
          description: `${s.active}/${s.sub}`,
          detail: s.description,
          svc: s,
        })),
        { placeHolder: `Services on ${connection.host.name} — pick one`, matchOnDescription: true, matchOnDetail: true }
      );
      if (!pickedService) { return; }
      const action = await vscode.window.showQuickPick(
        [
          { label: 'Status', value: 'status' as const },
          { label: 'Start', value: 'start' as const },
          { label: 'Stop', value: 'stop' as const },
          { label: 'Restart', value: 'restart' as const },
        ],
        { placeHolder: `Action for ${pickedService.svc.name}` }
      );
      if (!action) { return; }
      const needSudo = action.value !== 'status';
      const output = await SystemToolsService.getInstance().runServiceAction(
        connection, pickedService.svc.name, action.value, needSudo
      );
      outputChannel.appendLine(`\n── ${isWindowsServer(connection) ? 'service' : 'systemctl'} ${action.value} ${pickedService.svc.name} on ${connection.host.name} ──`);
      outputChannel.appendLine(output || '(no output)');
      outputChannel.show(true);
      logResult('manageRemoteService', true, `${action.value} ${pickedService.svc.name}`);
    } catch (err) {
      if ((err as Error).name === 'SudoCancelledError') { logResult('manageRemoteService', false, 'sudo cancelled'); return; }
      logResult('manageRemoteService', false, (err as Error).message);
      vscode.window.showErrorMessage(unlinked(`Service manager failed: ${(err as Error).message}`));
    }
  });

  return [procCmd, svcCmd];
}
