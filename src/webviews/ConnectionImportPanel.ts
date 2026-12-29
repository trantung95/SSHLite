import * as vscode from 'vscode';
import { infoLog, diagLog } from '../utils/diagnosticLog';

/**
 * One side (Current or Importing) of a connection in the diff view.
 */
export interface ImportSide {
  name: string;
  /** `username@host:port`. */
  detail: string;
  keyPath?: string;
  group?: string;
  /** "via bastion", for a host behind a jump host or a proxy. */
  route?: string;
  /** Proxy command: a program that connecting runs on this computer. */
  runsProgram?: string;
  credentialCount: number;
  pinnedCount: number;
}

/**
 * A connection row in the import review (issue #11 follow-up). Shown as a
 * two-column row: `current` (left, what the extension has now) vs `incoming`
 * (right, from the import file). `current` is undefined for a brand-new
 * connection.
 */
export interface ImportDiffRow {
  /** Stable id: host:port:username. */
  id: string;
  incoming: ImportSide;
  current?: ImportSide;
}

interface ImportMessage {
  type?: string;
  selectedIds?: unknown;
  level?: string;
  scope?: string;
  event?: string;
  payload?: unknown;
  message?: string;
  stack?: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Control and direction characters can hide or reorder what is read: write them out. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function show(text: string): string {
  return escapeHtml(text.replace(HIDDEN, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`));
}

export interface ImportPanelOptions {
  title: string;
  sourceLabel: string;
  /** Heading of the right column; "From file: <sourceLabel>" by default. */
  columnTitle?: string;
  /** Start with the current version chosen for connections that exist. */
  preferCurrent?: boolean;
  /** What the user should know before importing. */
  note?: readonly string[];
}

/**
 * Webview panel that reviews an import as a two-column "Current (this extension)"
 * vs "From <file>" table, split by a vertical divider. Conflicting connections
 * sort to the top (alphabetical) and get a radio per side (default: import from
 * file); new connections have a ticked box that can be unticked.
 * Resolves with the connection ids the user chose to import from the file, or
 * undefined if cancelled / closed.
 */
export class ConnectionImportPanel {
  static readonly viewType = 'sshLiteConnectionImport';

  static pick(rows: ImportDiffRow[], opts: ImportPanelOptions): Promise<string[] | undefined> {
    // Conflicts first, then new — each group sorted alphabetically by name.
    const sorted = rows.slice().sort((a, b) => {
      const ca = a.current ? 0 : 1;
      const cb = b.current ? 0 : 1;
      if (ca !== cb) {
        return ca - cb;
      }
      return a.incoming.name.toLowerCase().localeCompare(b.incoming.name.toLowerCase());
    });

    return new Promise((resolve) => {
      const panel = vscode.window.createWebviewPanel(
        ConnectionImportPanel.viewType,
        'Import Connections',
        vscode.ViewColumn.One,
        { enableScripts: true, retainContextWhenHidden: false }
      );

      let settled = false;
      const finish = (value: string[] | undefined): void => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
        try {
          panel.dispose();
        } catch {
          // already disposed
        }
      };

      panel.webview.onDidReceiveMessage((raw: ImportMessage) => {
        switch (raw?.type) {
          case 'import': {
            const ids = Array.isArray(raw.selectedIds)
              ? (raw.selectedIds as unknown[]).filter((x): x is string => typeof x === 'string')
              : [];
            infoLog('connection-import-panel', 'import', { count: ids.length });
            finish(ids);
            break;
          }
          case 'cancel': {
            infoLog('connection-import-panel', 'cancel', {});
            finish(undefined);
            break;
          }
          case 'log': {
            const scope = typeof raw.scope === 'string' ? raw.scope : 'connection-import-webview';
            const event = typeof raw.event === 'string' ? raw.event : 'unknown';
            const payload =
              raw.payload && typeof raw.payload === 'object' ? (raw.payload as Record<string, unknown>) : undefined;
            if (raw.level === 'diag') {
              diagLog(scope, event, payload);
            } else {
              infoLog(scope, event, payload);
            }
            break;
          }
          case 'webviewError': {
            infoLog('connection-import-webview', 'error', {
              message: typeof raw.message === 'string' ? raw.message : 'unknown',
              stack: typeof raw.stack === 'string' ? raw.stack : undefined,
            });
            break;
          }
          default:
            break;
        }
      });

      panel.onDidDispose(() => {
        if (!settled) {
          settled = true;
          resolve(undefined);
        }
      });

      panel.webview.html = ConnectionImportPanel.getHtml(panel.webview, sorted, opts);
      infoLog('connection-import-panel', 'open', {
        rows: sorted.length,
        conflicts: sorted.filter((r) => r.current).length,
      });
    });
  }

  private static makeNonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < 32; i++) {
      s += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return s;
  }

  /** Render one side's inner content; `other` (the opposite side) drives change highlighting. */
  private static sideHtml(side: ImportSide, other: ImportSide | undefined, kind: 'current' | 'incoming'): string {
    const chg = (a: unknown, b: unknown): string => (other && a !== b && kind === 'incoming' ? ' chg' : '');
    const lines: string[] = [];
    lines.push(`<div class="name${chg(side.name, other?.name)}">${show(side.name)}</div>`);
    lines.push(`<div class="f${chg(side.detail, other?.detail)}">${show(side.detail)}</div>`);
    if (side.group) {
      lines.push(`<div class="f${chg(side.group, other?.group)}">Group: ${show(side.group)}</div>`);
    }
    if (side.route) {
      lines.push(`<div class="f${chg(side.route, other?.route)}">${show(side.route)}</div>`);
    }
    if (side.runsProgram) {
      lines.push(`<div class="program">⚠ Runs a program on this computer:<code class="mono">${show(side.runsProgram)}</code></div>`);
    }
    if (side.keyPath) {
      lines.push(`<div class="f mono${chg(side.keyPath, other?.keyPath)}">🔑 ${show(side.keyPath)}</div>`);
    }
    const chips: string[] = [];
    if (side.credentialCount > 0) {
      chips.push(`<span class="chip${chg(side.credentialCount, other?.credentialCount)}">${side.credentialCount} credential${side.credentialCount > 1 ? 's' : ''}</span>`);
    }
    if (side.pinnedCount > 0) {
      chips.push(`<span class="chip${chg(side.pinnedCount, other?.pinnedCount)}">${side.pinnedCount} pinned</span>`);
    }
    if (chips.length) {
      lines.push(`<div class="chips">${chips.join('')}</div>`);
    }
    return `<div class="content">${lines.join('')}</div>`;
  }

  private static getHtml(webview: vscode.Webview, rows: ImportDiffRow[], opts: ImportPanelOptions): string {
    const nonce = ConnectionImportPanel.makeNonce();
    const cspSource = webview.cspSource;
    const csp = [
      `default-src 'none'`,
      `img-src ${cspSource}`,
      `style-src ${cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${cspSource}`,
    ].join('; ');

    const conflicts = rows.filter((r) => r.current).length;
    const programs = rows.filter((r) => r.incoming.runsProgram).length;
    const alert = programs
      ? `<div class="alert">⚠ ${programs} connection${programs === 1 ? ' runs' : 's run'} a program on this computer (marked below). Import ${programs === 1 ? 'it' : 'them'} only if you know the command.</div>`
      : '';
    const notes = opts.note?.length
      ? `<ul class="notes">${opts.note.map((n) => `<li>${show(n)}</li>`).join('')}</ul>`
      : '';

    // Each row is two equal halves split by the divider; the radio sits at the
    // START of its own half so header + radio + content all line up per side.
    const rowsHtml = rows
      .map((r, i) => {
        const isConflict = !!r.current;
        const id = escapeHtml(r.id);
        const currentSide = isConflict
          ? `<label for="r${i}l" class="side current"><span class="radio"><input type="radio" id="r${i}l" name="row${i}" data-side="local" data-id="${id}"${opts.preferCurrent ? ' checked' : ''} /></span>${ConnectionImportPanel.sideHtml(r.current as ImportSide, r.incoming, 'current')}</label>`
          : `<div class="side current empty">Not currently saved</div>`;
        // A new connection has a box, ticked: a lone radio could not be unticked
        const input = isConflict ? 'radio' : 'checkbox';
        const checked = isConflict && opts.preferCurrent ? '' : ' checked';
        const fileSide = `<label for="r${i}f" class="side incoming"><span class="radio"><input type="${input}" id="r${i}f" name="row${i}" data-side="file" data-id="${id}"${checked} /></span>${ConnectionImportPanel.sideHtml(r.incoming, r.current, 'incoming')}</label>`;
        return `<div class="trow${isConflict ? ' is-conflict' : ''}">${currentSide}<div class="vline"></div>${fileSide}</div>`;
      })
      .join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); margin: 0; }
  .wrap { display: flex; flex-direction: column; height: 100vh; }
  header { padding: 16px 20px 8px; }
  h1 { font-size: 1.15rem; margin: 0 0 4px; }
  .summary { color: var(--vscode-descriptionForeground); font-size: 0.85rem; }
  .toolbar { display: flex; align-items: center; gap: 8px; padding: 8px 20px; }
  .toolbar .spacer { flex: 1; }
  .count { color: var(--vscode-descriptionForeground); font-size: 0.85rem; }
  button { font-family: inherit; font-size: 0.85rem; border: none; border-radius: 4px; padding: 5px 12px; cursor: pointer; }
  .link-btn { background: transparent; color: var(--vscode-textLink-foreground); padding: 4px 6px; }
  .link-btn:hover { text-decoration: underline; }
  .scroll { flex: 1; overflow: auto; }
  .thead { display: flex; position: sticky; top: 0; z-index: 1; background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-input-border, rgba(128,128,128,0.25)); }
  .thead .h { flex: 1; padding: 8px 16px; color: var(--vscode-descriptionForeground); font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; }
  .vline { width: 1px; flex: none; background: var(--vscode-panel-border, var(--vscode-input-border, #555)); }
  .trow { display: flex; align-items: stretch; }
  .side { flex: 1; display: flex; align-items: flex-start; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--vscode-input-border, rgba(128,128,128,0.18)); cursor: pointer; min-width: 0; }
  .side.sel { background: var(--vscode-list-inactiveSelectionBackground, rgba(120,170,255,0.10)); }
  .side:hover { background: var(--vscode-list-hoverBackground); }
  .side.empty { color: var(--vscode-descriptionForeground); font-style: italic; align-items: center; cursor: default; }
  .side.empty:hover { background: none; }
  .radio { display: flex; align-items: center; padding-top: 1px; }
  .radio input { width: 16px; height: 16px; cursor: pointer; }
  .alert, .program { border: 1px solid var(--vscode-inputValidation-warningBorder, #b89500); background: var(--vscode-inputValidation-warningBackground, rgba(184,149,0,0.15)); border-radius: 4px; }
  .alert { margin-top: 8px; padding: 6px 10px; font-size: 0.85rem; }
  .program { padding: 4px 8px; font-size: 0.82rem; }
  .program code { display: block; white-space: pre-wrap; overflow-wrap: anywhere; }
  .notes { margin: 8px 0 0; padding-left: 18px; font-size: 0.82rem; max-height: 25vh; overflow: auto; overflow-wrap: anywhere; }
  .content { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .name { font-weight: 600; }
  .f { font-size: 0.82rem; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
  .mono { font-family: var(--vscode-editor-font-family, monospace); }
  .chg { background: var(--vscode-diffEditor-insertedTextBackground, rgba(155,185,85,0.25)); border-radius: 3px; padding: 0 3px; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
  .chip { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 8px; padding: 1px 8px; font-size: 0.72rem; }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 20px; border-top: 1px solid var(--vscode-input-border, transparent); }
  .primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .primary:hover { background: var(--vscode-button-hoverBackground); }
  .secondary { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>${show(opts.title)}</h1>
      <div class="summary">${rows.length} connection${rows.length === 1 ? '' : 's'} ${opts.columnTitle ? 'found' : 'in the file'}${conflicts ? ` · <strong>${conflicts}</strong> already exist (shown at the top). For each conflict, pick the current or the file version.` : ''}</div>
      ${alert}${notes}
    </header>
    <div class="toolbar">
      <button class="link-btn" id="none">Keep all current</button>
      <span class="spacer"></span>
      <span class="count" id="count"></span>
      <button class="link-btn" id="all">Use all from file</button>
    </div>
    <div class="scroll">
      <div class="thead">
        <div class="h">Current (this extension)</div>
        <div class="vline"></div>
        <div class="h">${show(opts.columnTitle ?? `From file: ${opts.sourceLabel}`)}</div>
      </div>
      ${rowsHtml}
    </div>
    <footer>
      <button class="secondary" id="cancel">Cancel</button>
      <button class="primary" id="import">Import selected</button>
    </footer>
  </div>
  <script nonce="${nonce}">
    var vscode = acquireVsCodeApi();
    try { vscode.postMessage({ type: 'log', level: 'info', scope: 'connection-import-webview', event: 'ready', payload: { rows: ${rows.length} } }); } catch (e) {}
    var fileInputs = Array.prototype.slice.call(document.querySelectorAll('input[data-side="file"]'));
    var localRadios = Array.prototype.slice.call(document.querySelectorAll('input[data-side="local"]'));
    var allInputs = Array.prototype.slice.call(document.querySelectorAll('input[data-side]'));
    var countEl = document.getElementById('count');
    function idOf(input) { return input.getAttribute('data-id'); }
    function ticked(input) { return input.checked; }
    function selectedIds() { return fileInputs.filter(ticked).map(idOf); }
    // Light-highlight whichever side is currently selected.
    function syncHighlights() { allInputs.forEach(function (r) { var s = r.closest('.side'); if (s) { s.classList.toggle('sel', r.checked); } }); }
    function refresh() { syncHighlights(); countEl.textContent = selectedIds().length + ' of ' + fileInputs.length + ' will be imported'; keepChoices(); }
    // The page is rebuilt when its tab is shown again: remember what was chosen.
    function keepChoices() { vscode.setState({ keepCurrent: localRadios.filter(ticked).map(idOf), skipped: fileInputs.filter(function (r) { return !r.checked; }).map(idOf) }); }
    var kept = vscode.getState();
    if (kept) {
      var current = kept.keepCurrent || [];
      var skipped = kept.skipped || [];
      localRadios.forEach(function (r) { r.checked = current.indexOf(idOf(r)) >= 0; });
      fileInputs.forEach(function (r) { r.checked = current.indexOf(idOf(r)) < 0 && skipped.indexOf(idOf(r)) < 0; });
    }
    allInputs.forEach(function (r) { r.addEventListener('change', refresh); });
    function chooseAll(file) { fileInputs.forEach(function (r) { r.checked = file; }); localRadios.forEach(function (r) { r.checked = !file; }); refresh(); }
    document.getElementById('all').addEventListener('click', function () { chooseAll(true); });
    document.getElementById('none').addEventListener('click', function () { chooseAll(false); });
    document.getElementById('cancel').addEventListener('click', function () { vscode.postMessage({ type: 'cancel' }); });
    document.getElementById('import').addEventListener('click', function () { vscode.postMessage({ type: 'import', selectedIds: selectedIds() }); });
    window.addEventListener('error', function (e) { try { vscode.postMessage({ type: 'webviewError', message: String(e.message), stack: e.error && e.error.stack }); } catch (x) {} });
    refresh();
  </script>
</body>
</html>`;
  }
}
