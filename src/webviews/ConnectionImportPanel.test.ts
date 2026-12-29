/**
 * ConnectionImportPanel tests (issue #11 follow-up — two-column import review).
 * Two columns (Current vs From file) split by a vertical divider; conflicts
 * sort to the top; conflicts get a radio per side (default file), new rows get
 * a locked/dimmed file radio. Driven via the createWebviewPanel mock.
 */

import * as vscode from 'vscode';
import { ConnectionImportPanel, ImportDiffRow } from './ConnectionImportPanel';

const NEW_ROW: ImportDiffRow = {
  id: '2.2.2.2:22:b',
  incoming: { name: 'Alpha', detail: 'b@2.2.2.2:22', credentialCount: 0, pinnedCount: 0 },
};
const CONFLICT_ROW: ImportDiffRow = {
  id: '1.1.1.1:22:a',
  incoming: { name: 'Zeta', detail: 'a@1.1.1.1:22', keyPath: '~/.ssh/new', credentialCount: 2, pinnedCount: 1 },
  current: { name: 'Zeta', detail: 'a@1.1.1.1:22', keyPath: '~/.ssh/old', credentialCount: 1, pinnedCount: 0 },
};
const rows = [NEW_ROW, CONFLICT_ROW]; // intentionally unsorted
const lastPanel = () => (vscode.window.createWebviewPanel as jest.Mock).mock.results.at(-1)!.value;
const html = () => lastPanel().webview.html as string;

describe('ConnectionImportPanel', () => {
  beforeEach(() => jest.clearAllMocks());

  it('labels the two columns (current extension vs the import file) with a divider', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 'Review import', sourceLabel: 'myfile.json' });
    expect(html()).toContain('Current (this extension)');
    expect(html()).toContain('From file: myfile.json');
    expect(html()).toContain('vline'); // vertical divider element
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('orders the toolbar to match the columns (Keep current left, Use file right)', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    const h = html();
    expect(h.indexOf('Keep all current')).toBeLessThan(h.indexOf('Use all from file'));
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('wires a light highlight onto the selected side', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    const h = html();
    expect(h).toContain('.side.sel'); // CSS for the selected-side highlight
    expect(h).toContain('classList.toggle'); // runtime sync of the highlight
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('sorts conflicts above non-conflicts (Zeta conflict before Alpha new)', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    expect(html().indexOf('Zeta')).toBeLessThan(html().indexOf('Alpha'));
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('gives a conflict a radio on each side (default = file) and a new row a ticked box', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    const h = html();
    expect(h).toContain('data-side="local"'); // conflict can choose current
    expect(h).toContain('data-side="file"');
    expect(h).toMatch(/type="checkbox"[^>]*data-id="2\.2\.2\.2:22:b" checked/); // can be unticked
    expect(h).not.toContain('disabled'); // must render as selected, never a greyed disabled control
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('highlights a changed field on the importing side', () => {
    const p = ConnectionImportPanel.pick([CONFLICT_ROW], { title: 't', sourceLabel: 'f' });
    expect(html()).toContain('chg'); // key path differs (~/.ssh/old -> ~/.ssh/new)
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('resolves with the selected ids on import', async () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    lastPanel()._fireMessage({ type: 'import', selectedIds: ['2.2.2.2:22:b'] });
    expect(await p).toEqual(['2.2.2.2:22:b']);
  });

  it('resolves undefined on cancel', async () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    lastPanel()._fireMessage({ type: 'cancel' });
    expect(await p).toBeUndefined();
  });

  it('resolves undefined when the panel is closed', async () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    lastPanel()._fireDispose();
    expect(await p).toBeUndefined();
  });

  it('escapes HTML in connection names and the source label (no injection)', () => {
    const p = ConnectionImportPanel.pick(
      [{ id: 'x', incoming: { name: '<img src=x onerror=alert(1)>', detail: 'd', credentialCount: 0, pinnedCount: 0 } }],
      { title: 't', sourceLabel: '<b>evil</b>' }
    );
    const h = html();
    expect(h).not.toContain('<img src=x');
    expect(h).toContain('&lt;img');
    expect(h).not.toContain('<b>evil</b>');
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  /** Run the page's script on stand-ins for its controls, as VS Code does each time the tab is shown. */
  function loadPage(page: string, memory: { state?: unknown }) {
    const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(page)![1];
    const posted: Array<{ type: string; selectedIds?: string[] }> = [];
    const element = (attributes: Record<string, string> = {}, checked = false) => {
      const listeners: Array<() => void> = [];
      return {
        checked,
        textContent: '',
        classList: { toggle: () => undefined },
        getAttribute: (name: string) => attributes[name],
        closest: () => null,
        addEventListener: (_: string, listener: () => void) => { listeners.push(listener); },
        fire: () => listeners.forEach((l) => l()),
      };
    };
    const inputs = [...page.matchAll(/<input type="(\w+)"[^>]*data-side="(\w+)" data-id="([^"]*)"( checked)?/g)].map((m) => ({
      side: m[2],
      ...element({ 'data-id': m[3] }, !!m[4]),
    }));
    // In a browser, ticking one radio of a row clears the other
    const byId = new Map<string, ReturnType<typeof element>>();
    const document = {
      querySelectorAll: (s: string) => inputs.filter((i) => !s.includes('data-side="') || s.includes(`"${i.side}"`)),
      getElementById: (id: string) => byId.get(id) ?? byId.set(id, element()).get(id),
    };
    const api = {
      postMessage: (m: { type: string }) => posted.push(m),
      getState: () => memory.state,
      setState: (s: unknown) => { memory.state = s; },
    };
    new Function('document', 'window', 'acquireVsCodeApi', script)(document, { addEventListener: () => undefined }, () => api);
    const click = (id: string) => byId.get(id)!.fire();
    const imported = () => { click('import'); return posted.filter((m) => m.type === 'import').at(-1)!.selectedIds; };
    return { inputs, click, imported };
  }

  it('lets a new connection be left out, one by one or with "Keep all current", and remembers it', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    const memory = {};
    const first = loadPage(html(), memory);
    expect(first.imported()!.sort()).toEqual([CONFLICT_ROW.id, NEW_ROW.id].sort());
    first.click('none');
    expect(first.imported()).toEqual([]);
    expect(loadPage(html(), memory).imported()).toEqual([]);
    first.click('all');
    expect(loadPage(html(), memory).imported()).toHaveLength(2);
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  it('can start with the current version chosen for connections that exist', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f', preferCurrent: true });
    expect(loadPage(html(), {}).imported()).toEqual([NEW_ROW.id]);
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });

  describe('routes and odd text', () => {
    const row = (incoming: Partial<ImportDiffRow['incoming']>): ImportDiffRow => ({
      id: 'x', incoming: { name: 'n', detail: 'd', credentialCount: 0, pinnedCount: 0, ...incoming },
    });
    const show = (incoming: Partial<ImportDiffRow['incoming']>, note?: string[]) => {
      const p = ConnectionImportPanel.pick([row(incoming)], { title: 't', sourceLabel: 'f', note });
      const page = html();
      lastPanel()._fireMessage({ type: 'cancel' });
      void p;
      return page;
    };

    it('says clearly that a proxy command runs a program here, and shows all of it', () => {
      const page = show({ runsProgram: 'nc %h %p' + ' '.repeat(300) + '; <evil>\n&' });
      expect(page).toContain('1 connection runs a program on this computer');
      expect(page).toContain('Runs a program on this computer:');
      expect(page).toContain('; &lt;evil&gt;&lt;U+000A&gt;&amp;</code>');
      expect(page).toContain('white-space: pre-wrap');
      expect(page).not.toContain('<evil>');
    });

    it('says nothing about programs when no connection runs one', () => {
      expect(show({ route: 'via bastion' })).not.toContain('runs a program');
      expect(html()).toContain('via bastion');
    });

    it('makes characters that hide or reorder text visible', () => {
      const page = show({ name: 'a\u202Egnp.exe\u200Bb\u0007', group: 'g\u2066', route: 'via x\ty' });
      expect(page).toContain('a&lt;U+202E&gt;gnp.exe&lt;U+200B&gt;b&lt;U+0007&gt;');
      expect(page).toContain('Group: g&lt;U+2066&gt;');
      expect(page).toContain('via x&lt;U+0009&gt;y');
    });

    it('shows the notes of the import, escaped', () => {
      const page = show({}, ['Passwords are not imported.', 'Left out: <b> (no host name)']);
      expect(page).toContain('<li>Passwords are not imported.</li><li>Left out: &lt;b&gt; (no host name)</li>');
    });
  });

  it('keeps the rows set to "current" when the tab is hidden and shown again (S6)', () => {
    const p = ConnectionImportPanel.pick(rows, { title: 't', sourceLabel: 'f' });
    const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html())![1];
    let state: unknown;
    /** Load the page as VS Code does each time the tab is shown; returns its controls. */
    const load = () => {
      const listeners = new Map<object, () => void>();
      const element = (attributes: Record<string, string> = {}) => ({
        checked: false,
        textContent: '',
        style: {},
        classList: { toggle: () => undefined, add: () => undefined, remove: () => undefined },
        getAttribute: (name: string) => attributes[name],
        closest: () => element(),
        querySelector: () => element(),
        querySelectorAll: () => [],
        addEventListener(_: string, listener: () => void) { listeners.set(this, listener); },
      });
      const file = rows.map((r) => ({ ...element({ 'data-id': r.id, 'data-side': 'file' }), checked: true }));
      const local = [element({ 'data-id': CONFLICT_ROW.id, 'data-side': 'local' })];
      const byId = new Map<string, any>();
      const document = {
        querySelectorAll: (s: string) => (s.includes('file') ? file : s.includes('local') ? local : [...file, ...local]),
        querySelector: () => element(),
        getElementById: (id: string) => byId.get(id) ?? byId.set(id, element()).get(id),
        addEventListener: () => undefined,
      };
      const api = { postMessage: () => undefined, getState: () => state, setState: (s: unknown) => { state = s; } };
      new Function('document', 'window', 'acquireVsCodeApi', script)(document, { addEventListener: () => undefined }, () => api);
      return { local: local[0], change: () => [...listeners.values()].forEach((l) => l.call(undefined)), listeners };
    };

    const first = load();
    first.local.checked = true;
    first.listeners.get(first.local)!();
    expect(load().local.checked).toBe(true);
    lastPanel()._fireMessage({ type: 'cancel' });
    return p;
  });
});
