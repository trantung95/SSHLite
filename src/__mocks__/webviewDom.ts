/**
 * A small document for webview tests: enough HTML parsing, querying and events to run
 * a page of webview-src in Node. Attribute values and text are read and escaped as the HTML
 * standard says, because that is what the tests are about. There is no layout, see FakeNode.rectOf.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import * as esbuild from 'esbuild';

const VOID_TAGS = new Set(['input', 'br', 'meta', 'link', 'img']);

const decode = (s: string): string => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');
const encodeText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const dataName = (key: string): string => 'data-' + key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

/** Inline styles as CSSOM keeps them: properties, and all of them together in cssText */
class FakeStyle {
  [property: string]: any;
  setProperty(name: string, value: string): void { this[name] = value; }
  get cssText(): string { return Object.entries(this).map(([k, v]) => `${k}: ${v};`).join(' '); }
  set cssText(text: string) {
    for (const k of Object.keys(this)) delete this[k];
    for (const m of text.matchAll(/([^\s:;]+): ([^;]*);/g)) this[m[1]] = m[2];
  }
}

export class FakeNode {
  parentElement: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  text = '';
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<(e: any) => void>> = {};
  style: FakeStyle = new FakeStyle();
  value = '';
  checked = false;
  disabled = false;
  scrollTop = 0;
  offsetWidth = 300;
  placeholder = '';
  /** The element with the keyboard focus, null for none */
  static active: FakeNode | null = null;

  constructor(public tag: string) {}

  get nodeType(): number { return this.tag === '#text' ? 3 : 1; }
  get nodeName(): string { return this.tag.toUpperCase(); }
  get nodeValue(): string | null { return this.tag === '#text' ? this.text : null; }
  set nodeValue(v: string | null) { this.text = v ?? ''; }
  get attributes(): Array<{ name: string; value: string }> { return Object.entries(this.attrs).map(([name, value]) => ({ name, value })); }
  hasAttribute(name: string): boolean { return name in this.attrs; }
  getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
  setAttribute(name: string, value: string): void { this.attrs[name] = String(value); }
  removeAttribute(name: string): void { delete this.attrs[name]; }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentElement?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get id(): string { return this.attrs.id; }
  get title(): string { return this.attrs.title ?? ''; }
  set title(v: string) { this.attrs.title = v; }
  get className(): string { return this.attrs.class ?? ''; }
  set className(v: string) { this.attrs.class = v; }
  get dataset(): Record<string, string> {
    return new Proxy({}, {
      get: (_, key: string) => this.attrs[dataName(key)],
      set: (_, key: string, v) => { this.attrs[dataName(key)] = String(v); return true; },
    });
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const toggle = (c: string, on = !names().includes(c)) => {
      this.className = [...names().filter((n) => n !== c), ...(on ? [c] : [])].join(' ');
    };
    return { contains: (c: string) => names().includes(c), add: (c: string) => toggle(c, true), remove: (c: string) => toggle(c, false), toggle };
  }
  get tabIndex(): number { return Number(this.attrs.tabindex ?? (['input', 'button'].includes(this.tag) ? 0 : -1)); }
  get nextElementSibling(): FakeNode | null {
    const all = this.parentElement?.childNodes ?? [];
    return all.slice(all.indexOf(this) + 1).find((n) => n.tag !== '#text') ?? null;
  }
  contains(other: FakeNode | null): boolean {
    for (let n = other; n; n = n.parentElement) if (n === this) return true;
    return false;
  }
  /** Grows with every element that is added or removed */
  static changes = 0;
  /** Without a layout everything is 0 high at the top. A test can put one here. */
  static rectOf: (n: FakeNode) => { top: number; bottom: number; height: number } = () => ({ top: 0, bottom: 0, height: 0 });
  getBoundingClientRect() { return FakeNode.rectOf(this); }
  /** A browser takes the focus from an element that leaves the page, and tells it so */
  private loseFocus(gone: FakeNode[]): void {
    const active = FakeNode.active;
    if (active && gone.some((n) => n.contains(active))) { FakeNode.active = null; active.fire('blur'); }
  }
  get textContent(): string {
    return this.tag === '#text' ? this.text : this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.clear();
    if (v !== '' && v !== null && v !== undefined) this.appendChild(textNode(String(v)));
  }
  get innerHTML(): string {
    return this.childNodes.map((c) => (c.tag === '#text' ? encodeText(c.text) : `<${c.tag}>${c.innerHTML}</${c.tag}>`)).join('');
  }
  set innerHTML(html: string) { this.clear(); parseInto(this, html); }
  insertAdjacentHTML(_where: 'beforeend', html: string): void { parseInto(this, html); }
  private clear(): void {
    FakeNode.changes++;
    const gone = this.childNodes;
    this.childNodes = [];
    this.loseFocus(gone);
  }

  /** Leaves its place, and like in a browser the focus is lost with it. */
  private detach(): void {
    const parent = this.parentElement;
    if (!parent) return;
    parent.childNodes = parent.childNodes.filter((x) => x !== this);
    this.loseFocus([this]);
    this.parentElement = null;
  }
  isEqualNode(o: FakeNode): boolean {
    const own = (n: FakeNode) => JSON.stringify([n.tag, n.text, n.style.cssText, Object.entries(n.attrs).sort()]);
    return own(this) === own(o) && this.childNodes.length === o.childNodes.length && this.childNodes.every((c, i) => c.isEqualNode(o.childNodes[i]));
  }

  appendChild(c: FakeNode): FakeNode { FakeNode.changes++; c.detach(); c.parentElement = this; this.childNodes.push(c); return c; }
  removeChild(c: FakeNode): FakeNode { FakeNode.changes++; c.detach(); return c; }
  insertBefore(c: FakeNode, before: FakeNode | null): FakeNode {
    if (!before) return this.appendChild(c);
    FakeNode.changes++;
    c.detach();
    c.parentElement = this;
    this.childNodes.splice(this.childNodes.indexOf(before), 0, c);
    return c;
  }
  replaceWith(c: FakeNode): void {
    const parent = this.parentElement!;
    parent.childNodes[parent.childNodes.indexOf(this)] = c;
    c.parentElement = parent;
    this.loseFocus([this]);
  }
  remove(): void { this.parentElement?.removeChild(this); }

  descendants(): FakeNode[] {
    return this.childNodes.filter((c) => c.tag !== '#text').flatMap((c) => [c, ...c.descendants()]);
  }
  matches(selector: string): boolean {
    return selector.split(',').map((s) => s.trim()).some((s) => {
      const [last, ...outer] = s.split(/\s+(?![^[]*\])/).reverse();
      if (outer.length) return this.matches(last) && !!this.parentElement?.closest(outer.reverse().join(' '));
      // tag, #id, .class and [name] or [name="value"], alone or together
      const parts = s.match(/\[[^\]]+\]|[.#]?[^.#[]+/g) ?? [];
      return parts.length > 0 && parts.every((part) => {
        if (part[0] === '.') return this.classList.contains(part.slice(1));
        if (part[0] === '#') return this.id === part.slice(1);
        if (part[0] !== '[') return this.tag === part;
        const [, name, value] = /^\[([^=\]]+)(?:="(.*)")?\]$/.exec(part)!;
        return name in this.attrs && (value === undefined || this.attrs[name] === value);
      });
    });
  }
  querySelectorAll(selector: string): FakeNode[] { return this.descendants().filter((n) => n.matches(selector)); }
  querySelector(selector: string): FakeNode | null { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): FakeNode | null {
    for (let n: FakeNode | null = this; n; n = n.parentElement) if (n.matches(selector)) return n;
    return null;
  }

  addEventListener(type: string, listener: (e: any) => void): void { (this.listeners[type] ??= []).push(listener); }
  fire(type: string, props: Record<string, unknown> = {}): void {
    let stopped = false;
    const event = { type, target: this, preventDefault: () => undefined, stopPropagation: () => { stopped = true; }, ...props };
    for (let n: FakeNode | null = this; n && !stopped; n = n.parentElement) {
      for (const listener of n.listeners[type] ?? []) listener(event);
    }
  }
  click(props: Record<string, unknown> = {}): void { if (!this.disabled) this.fire('click', props); }
  focus(): void {
    const before = FakeNode.active;
    if (before === this) return;
    FakeNode.active = this;
    before?.fire('blur');
  }
  select(): void { /* nothing to select */ }
  scrollIntoView(): void { /* there is no layout */ }
}

function textNode(text: string): FakeNode {
  const node = new FakeNode('#text');
  node.text = text;
  return node;
}

function parseInto(root: FakeNode, html: string): void {
  // Comments and doctype, tags with their attributes, or text
  const token = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|[^<]+|</gi;
  let current = root;
  for (const m of html.replace(/\r\n?/g, '\n').matchAll(token)) {
    if (m[0].startsWith('<!')) continue;
    if (!m[2]) { current.appendChild(textNode(decode(m[0]))); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      let open: FakeNode | null = current;
      while (open && open !== root && open.tag !== tag) open = open.parentElement;
      if (open && open !== root) current = open.parentElement!;
      continue;
    }
    const node = new FakeNode(tag);
    for (const a of m[3].matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) {
      node.attrs[a[1].toLowerCase()] ??= decode(a[2] ?? a[3] ?? a[4] ?? '');
    }
    node.checked = 'checked' in node.attrs;
    node.disabled = 'disabled' in node.attrs;
    node.value = node.attrs.value ?? '';
    current.appendChild(node);
    if (!VOID_TAGS.has(tag)) current = node;
  }
}

/** Run webview-src/<name> in a fresh document. `state` is what the page saved with setState before. */
export function loadWebview(name: string, state?: unknown) {
  const source = path.resolve(__dirname, '../../webview-src', name);
  const script = esbuild.buildSync({
    entryPoints: [path.join(source, 'index.ts')], bundle: true, format: 'iife', target: ['es2020'], write: false,
  }).outputFiles[0].text;

  const root = new FakeNode('#document');
  parseInto(root, fs.readFileSync(path.join(source, 'index.html'), 'utf8'));
  FakeNode.active = null;
  FakeNode.rectOf = () => ({ top: 0, bottom: 0, height: 0 });
  let selection: any = { isCollapsed: true };
  const byId = (id: string) => root.descendants().find((n) => n.id === id) ?? null;
  const document = Object.assign(root, {
    getElementById: byId,
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_: string, tag: string) => new FakeNode(tag),
    createTextNode: textNode,
    body: root.querySelector('body'),
    hasFocus: () => true,
    getSelection: () => selection,
  });
  Object.defineProperty(document, 'activeElement', { get: () => FakeNode.active ?? document.body });

  /** Messages from the webview to the extension; its log lines are apart */
  const sent: any[] = [];
  const logs: any[] = [];
  const listeners: Record<string, Array<(e: any) => void>> = {};
  const saved = { state };
  const window = {
    innerWidth: 1200,
    addEventListener: (type: string, listener: (e: any) => void) => { (listeners[type] ??= []).push(listener); },
  };
  const onResize: Array<() => void> = [];
  class ResizeObserver {
    constructor(private readonly listener: () => void) {}
    observe(): void { onResize.push(this.listener); } // there is no layout: see resize()
  }
  vm.runInNewContext(script, {
    ResizeObserver,
    window, document, console,
    // Looked up at each call, so that a test can switch to fake timers after the page was loaded
    performance: { now: () => performance.now() },
    // A page that waits must not keep the test run alive
    setTimeout: (run: () => void, ms: number) => { const timer = setTimeout(run, ms); (timer as any).unref?.(); return timer; },
    clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
    acquireVsCodeApi: () => ({
      postMessage: (m: any) => { (m.type === 'log' ? logs : sent).push(JSON.parse(JSON.stringify(m))); },
      getState: () => saved.state,
      setState: (next: unknown) => { saved.state = JSON.parse(JSON.stringify(next)); },
    }),
  });
  /** An event of the window, such as message or error */
  const emit = (type: string, event: unknown) => { for (const listener of listeners[type] ?? []) listener(event); };
  return {
    sent,
    logs,
    saved,
    emit,
    focused: () => FakeNode.active,
    /** Something got another size */
    resize: () => onResize.forEach((listener) => listener()),
    /** What document.getSelection() gives */
    select: (value: unknown) => { selection = value; },
    $: (id: string) => byId(id)!,
    all: (selector: string) => root.querySelectorAll(selector),
    /** A message from the extension to the webview */
    receive: (message: unknown) => { emit('message', { data: JSON.parse(JSON.stringify(message)) }); },
  };
}

export const loadSearchWebview = () => loadWebview('search');
