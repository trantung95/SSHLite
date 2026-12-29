// webview-src/monitor/log.ts
//
// The page cannot write to the Output channel, so its log lines travel as messages.
// 'info' is always written, 'diag' only with sshLite.diagnosticLogging.
import type { FromPage } from '../../src/services/monitor/types';

interface VsCodeApi {
  postMessage: (message: FromPage) => void;
  getState: () => unknown;
  setState: (state: unknown) => void;
}
declare const acquireVsCodeApi: () => VsCodeApi;

/** VS Code hands this out only once per page. */
export const vscode = acquireVsCodeApi();

function emit(level: 'info' | 'diag', event: string, payload?: Record<string, unknown>): void {
  vscode.postMessage({ type: 'log', level, scope: 'monitor-page', event, payload });
}

export const info = (event: string, payload?: Record<string, unknown>): void => emit('info', event, payload);
export const diag = (event: string, payload?: Record<string, unknown>): void => emit('diag', event, payload);
