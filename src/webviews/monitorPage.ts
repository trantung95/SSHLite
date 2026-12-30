import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { FromPage, MonitorView } from '../services/monitor/types';
import { diagLog, infoLog } from '../utils/diagnosticLog';
import { unlinked } from '../utils/notificationText';

export interface PageOwner {
  view(): MonitorView;
  /** Everything except "ready" and "log", which are handled here */
  receive(message: FromPage): Promise<void> | void;
  shown?(visible: boolean): void;
  closed(): void;
}

/** One tab with the page of webview-src/monitor. Its owner holds the state: a hidden page is dropped. */
export class MonitorPage {
  /** VS Code throws when a closed panel is asked anything. */
  private open = true;

  private constructor(private readonly panel: vscode.WebviewPanel, private readonly owner: PageOwner) {}

  static open(context: vscode.ExtensionContext, title: string, owner: PageOwner): MonitorPage {
    const root = vscode.Uri.joinPath(context.extensionUri, 'media', 'monitor');
    const panel = vscode.window.createWebviewPanel('sshLiteMonitor', title, vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: false, localResourceRoots: [root],
    });
    const page = new MonitorPage(panel, owner);
    let wasVisible = true;
    panel.onDidDispose(() => {
      page.open = false;
      infoLog('monitor-panel', 'close', { title });
      owner.closed();
    });
    panel.onDidChangeViewState(() => {
      if (panel.visible === wasVisible) { return; }
      wasVisible = panel.visible;
      diagLog('monitor-panel', 'visibility', { title, visible: wasVisible });
      owner.shown?.(wasVisible);
    });
    panel.webview.onDidReceiveMessage((message: FromPage) => page.receive(message));
    panel.webview.html = html(panel.webview, root, path.join(context.extensionPath, 'media', 'monitor', 'index.html'));
    infoLog('monitor-panel', 'open', { title });
    return page;
  }

  get visible(): boolean { return this.open && this.panel.visible; }

  reveal(): void { this.panel.reveal(); }

  close(): void { this.panel.dispose(); }

  update(): void {
    if (this.visible) { void this.panel.webview.postMessage({ type: 'view', view: this.owner.view() }); }
  }

  private async receive(message: FromPage): Promise<void> {
    if (!message || typeof message !== 'object') { return; }
    if (message.type === 'log') {
      const payload = message.payload && typeof message.payload === 'object' ? message.payload as Record<string, unknown> : undefined;
      (message.level === 'info' ? infoLog : diagLog)('monitor-page', String(message.event), payload);
      return;
    }
    if (message.type === 'ready') {
      this.update();
      return;
    }
    infoLog('monitor-panel', 'request', { type: message.type });
    try {
      await this.owner.receive(message);
    } catch (error) {
      if ((error as Error).name === 'SudoCancelledError' || (error as Error).name === 'AbortError') { return; }
      infoLog('monitor-panel', 'request/failed', { type: message.type, error: (error as Error).message });
      void vscode.window.showErrorMessage(unlinked(`Server Monitor: ${(error as Error).message}`));
    }
  }
}

function html(webview: vscode.Webview, root: vscode.Uri, file: string): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource}`;
  return fs.readFileSync(file, 'utf8')
    .replace('__CSP__', csp)
    .replace('__STYLES_URI__', webview.asWebviewUri(vscode.Uri.joinPath(root, 'main.css')).toString())
    .replace('__SCRIPT_URI__', webview.asWebviewUri(vscode.Uri.joinPath(root, 'main.js')).toString())
    .replace('__NONCE__', nonce);
}
