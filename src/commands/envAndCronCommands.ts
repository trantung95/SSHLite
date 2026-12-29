import * as vscode from 'vscode';
import { SSHConnection } from '../connection/SSHConnection';
import { ENV_SCHEME, CRON_SCHEME, NO_CRONTAB_ON_WINDOWS, buildUri } from '../providers/VirtualDocProviders';
import { ToolsContext, pickConnection } from './sshToolsCommands';
import { isWindowsServer } from '../utils/windowsServer';
import { unlinked } from '../utils/notificationText';

/** Save the tab like Ctrl+S does; the crontab provider installs it and VS Code shows a failure. */
async function saveCrontabDocument(document: vscode.TextDocument): Promise<void> {
  if (!document.isDirty) {
    vscode.window.setStatusBarMessage('No changes to save in this crontab', 3000);
    return;
  }
  await document.save();
}

/**
 * The account in the name of a tab. VS Code tells tabs apart by it when the servers differ only in upper
 * and lower case. "/", "?", "#" and "%" have a meaning in an address.
 */
const tabLabel = ({ host }: SSHConnection): string => `${host.username}@${host.name}`.replace(/[\\/?#%]/g, '_');

export function registerEnvAndCronCommands(ctx: ToolsContext): vscode.Disposable[] {
  const { log, logResult, envProvider, cronProvider } = ctx;
  const disposables: vscode.Disposable[] = [];

  disposables.push(vscode.commands.registerCommand('sshLite.showRemoteEnv', async (preConn?: SSHConnection) => {
    const connection = await pickConnection('Pick host to inspect environment', preConn);
    if (!connection) { return; }
    log('showRemoteEnv', connection.host.name);
    const uri = buildUri(ENV_SCHEME, connection.id, 'env-' + tabLabel(connection) + '.txt');
    envProvider.refresh(uri);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
  }));

  disposables.push(vscode.commands.registerCommand('sshLite.editRemoteCron', async (preConn?: SSHConnection) => {
    const connection = await pickConnection('Pick host to view crontab', preConn);
    if (!connection) { return; }
    log('editRemoteCron', connection.host.name);
    if (isWindowsServer(connection)) {
      logResult('editRemoteCron', false, 'Windows server');
      vscode.window.showWarningMessage(NO_CRONTAB_ON_WINDOWS);
      return;
    }
    const uri = buildUri(CRON_SCHEME, connection.id, 'crontab-' + tabLabel(connection) + '.cron');
    const unsaved = vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.toString() === uri.toString());
    let current: string | undefined;
    if (!unsaved) {
      try {
        current = await cronProvider.load(uri);
      } catch (err) {
        logResult('editRemoteCron', false, (err as Error).message);
        vscode.window.showErrorMessage(unlinked((err as Error).message));
        return;
      }
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    const opened = unsaved ? 'This crontab has unsaved changes.' : current ? 'Crontab opened.' : 'This account has no crontab yet.';
    const choice = await vscode.window.showInformationMessage(
      unlinked(opened + ' Edit it and save it like any file, or use "Save Remote Crontab", to apply it on ' + connection.host.name + '.'),
      'Save Remote Crontab'
    );
    if (choice === 'Save Remote Crontab') {
      await saveCrontabDocument(doc);
    }
  }));

  disposables.push(vscode.commands.registerCommand('sshLite.saveRemoteCron', async () => {
    const active = vscode.window.activeTextEditor;
    if (!active || active.document.uri.scheme !== CRON_SCHEME) {
      vscode.window.showErrorMessage('Open a remote crontab first (Edit Remote Cron).');
      return;
    }
    await saveCrontabDocument(active.document);
  }));

  return disposables;
}
