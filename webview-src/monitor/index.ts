// webview-src/monitor/index.ts
//
// The page of the server monitor. It draws the last view that the extension sent and sends back
// what the user clicks. The extension checks every request; nothing is decided here.
import { WATCH_CHOICES, type FromPage, type MonitorView, type RowId, type ToPage } from '../../src/services/monitor/types';
import { update } from './dom';
import { diag, info, vscode } from './log';
import { drawView, isOld, type PageState } from './view';

const OLD_NUMBERS_MS = 30_000;

const root = document.getElementById('app')!;
const saved = vscode.getState() as Partial<PageState> | undefined;
const state: PageState = { row: null, all: [], ...saved, sort: { cpu: 'cpu', memory: 'memory', ...saved?.sort } };

let view: MonitorView | undefined;
let hovered: string | null = null;
let clock: ReturnType<typeof setTimeout> | undefined;
/** The answer that the user waits for. It appears below the list, often outside the window. */
let awaited: 'scan' | 'ports' | null = null;

/** The part of the CPU bar and the line in the list that belong to the same process */
function highlight(): void {
  for (const el of root.querySelectorAll('[data-pid]')) {
    el.classList.toggle('hot', el.getAttribute('data-pid') === hovered);
  }
}

function draw(): void {
  if (!view) { return; }
  update(root, drawView(view, state, Date.now()));
  highlight();
  clearTimeout(clock);
  // "6 minutes ago" must not stand still. This asks nothing from the server.
  if (isOld(view)) { clock = setTimeout(draw, OLD_NUMBERS_MS); }
}

/** Shows the awaited answer once, unless the user did something else in the meantime. */
function showAnswer(): void {
  if (!awaited || view?.kind !== 'server' || !view[awaited] || view[awaited]!.status === 'running') { return; }
  const answer = root.querySelector(`[data-key="${awaited}"]`);
  awaited = null;
  answer?.scrollIntoView({ block: 'nearest' });
}

function change(next: Partial<PageState>): void {
  Object.assign(state, next);
  vscode.setState(state);
  draw();
}

const choose = (row: string) => {
  info('row-select', { row });
  change({ row: row as RowId });
};

function followFinding(id: string): void {
  const finding = view?.kind === 'server' ? view.findings.find((f) => f.id === id) : undefined;
  if (!finding?.row) { return; }
  choose(finding.row);
  if (finding.folder) { send({ type: 'scan', path: finding.folder }); }
  const row = [...root.querySelectorAll<HTMLElement>('.row')].find((el) => el.getAttribute('data-arg') === finding.row);
  row?.focus({ preventScroll: true });
  root.querySelector('.detail')?.scrollIntoView({ block: 'nearest' });
}

/** What a click on data-act="…" does with its data-arg */
const ACTIONS: Record<string, (arg: string) => FromPage | void> = {
  row: choose,
  finding: followFinding,
  all: (id) => change({ all: state.all.includes(id) ? state.all.filter((a) => a !== id) : [...state.all, id] }),
  sort: (arg) => {
    const [row, by] = arg.split(' ') as Array<'cpu' | 'memory'>;
    change({ sort: { ...state.sort, [row]: by } });
  },
  check: () => ({ type: 'check' }),
  stop: (pid) => ({ type: 'stop', pid: Number(pid) }),
  scan: (path) => ({ type: 'scan', path }),
  stopScan: () => ({ type: 'stopScan' }),
  showFolder: (path) => ({ type: 'showFolder', path }),
  ports: () => ({ type: 'ports' }),
  forward: (port) => ({ type: 'forward', port: Number(port) }),
  serviceLog: (name) => ({ type: 'serviceLog', name }),
  restartService: (name) => ({ type: 'restartService', name }),
  services: () => ({ type: 'services' }),
  terminal: () => ({ type: 'terminal' }),
  reconnect: () => ({ type: 'reconnect' }),
  open: (id) => ({ type: 'open', id }),
};

function send(message: FromPage): void {
  diag('send', { type: message.type });
  if (message.type === 'scan' || message.type === 'ports') { awaited = message.type; }
  vscode.postMessage(message);
}

// These come before the click that asks for something.
for (const type of ['wheel', 'keydown', 'pointerdown']) { window.addEventListener(type, () => { awaited = null; }, { passive: true }); }
root.addEventListener('click', (e) => {
  const target = (e.target as Element).closest('[data-act]');
  if (!target || target.hasAttribute('disabled') || target.getAttribute('aria-disabled') === 'true') { return; }
  const message = ACTIONS[target.getAttribute('data-act')!](target.getAttribute('data-arg') ?? '');
  if (message) { send(message); }
});

root.addEventListener('change', (e) => {
  const seconds = Number((e.target as HTMLSelectElement).value);
  if (WATCH_CHOICES.some((choice) => choice === seconds)) { send({ type: 'watch', seconds }); }
});

const hover = (pid: string | null) => {
  if (pid !== hovered) { hovered = pid; highlight(); }
};
for (const type of ['mouseover', 'focusin']) {
  root.addEventListener(type, (e) => hover((e.target as Element).closest('[data-pid]')?.getAttribute('data-pid') ?? null));
}
for (const type of ['mouseleave', 'focusout']) { root.addEventListener(type, () => hover(null)); }

window.addEventListener('error', (e) => info('error', { message: e.message, stack: (e.error as Error | undefined)?.stack }));
window.addEventListener('unhandledrejection', (e) => info('unhandled-rejection', { reason: String(e.reason) }));
window.addEventListener('message', (e: MessageEvent<ToPage>) => {
  if (e.data?.type !== 'view') { return; }
  view = e.data.view;
  diag('view', { kind: view.kind, status: view.kind === 'server' ? view.status : undefined });
  draw();
  showAnswer();
});

info('mount', { restored: !!saved });
vscode.postMessage({ type: 'ready' });
