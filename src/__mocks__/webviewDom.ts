/**
 * A small document for webview tests: enough HTML parsing, querying and events to run
 * webview-src/search in Node. Attribute values and text are read and escaped as the HTML
 * standard says, because that is what the tests are about. There is no layout.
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

export class FakeNode {
  parentElement: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  text = '';
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<(e: any) => void>> = {};
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  scrollTop = 0;
  offsetWidth = 300;
  placeholder = '';

  constructor(public tag: string) {}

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
  get textContent(): string {
    return this.tag === '#text' ? this.text : this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '' && v !== null && v !== undefined) this.appendChild(textNode(String(v)));
  }
  get innerHTML(): string {
    return this.childNodes.map((c) => (c.tag === '#text' ? encodeText(c.text) : `<${c.tag}>${c.innerHTML}</${c.tag}>`)).join('');
  }
  set innerHTML(html: string) { this.childNodes = []; parseInto(this, html); }

  appendChild(c: FakeNode): FakeNode { c.parentElement = this; this.childNodes.push(c); return c; }
  removeChild(c: FakeNode): FakeNode { this.childNodes = this.childNodes.filter((x) => x !== c); return c; }
  insertBefore(c: FakeNode, before: FakeNode): FakeNode {
    c.parentElement = this;
    this.childNodes.splice(this.childNodes.indexOf(before), 0, c);
    return c;
  }
  replaceWith(c: FakeNode): void {
    const parent = this.parentElement!;
    parent.childNodes[parent.childNodes.indexOf(this)] = c;
    c.parentElement = parent;
  }
  remove(): void { this.parentElement?.removeChild(this); }

  descendants(): FakeNode[] {
    return this.childNodes.filter((c) => c.tag !== '#text').flatMap((c) => [c, ...c.descendants()]);
  }
  matches(selector: string): boolean {
    return selector.split(',').map((s) => s.trim()).some((s) => {
      if (s[0] === '.') return s.slice(1).split('.').every((c) => this.classList.contains(c));
      return s[0] === '#' ? this.id === s.slice(1) : this.tag === s;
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
  click(): void { this.fire('click'); }
  focus(): void { /* nothing to focus */ }
  select(): void { /* nothing to select */ }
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
  for (const m of html.matchAll(token)) {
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

/** Run webview-src/search in a fresh document. */
export function loadSearchWebview() {
  const source = path.resolve(__dirname, '../../webview-src/search');
  const script = esbuild.buildSync({
    entryPoints: [path.join(source, 'index.ts')], bundle: true, format: 'iife', target: ['es2020'], write: false,
  }).outputFiles[0].text;

  const root = new FakeNode('#document');
  parseInto(root, fs.readFileSync(path.join(source, 'index.html'), 'utf8'));
  const byId = (id: string) => root.descendants().find((n) => n.id === id) ?? null;
  const document = Object.assign(root, {
    getElementById: byId,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: textNode,
    body: root.querySelector('body'),
  });

  /** Messages from the webview to the extension */
  const sent: any[] = [];
  const onMessage: Array<(e: { data: unknown }) => void> = [];
  const window = {
    innerWidth: 1200,
    addEventListener: (type: string, listener: (e: any) => void) => { if (type === 'message') onMessage.push(listener); },
  };
  vm.runInNewContext(script, {
    window, document, console, performance, setTimeout, clearTimeout,
    acquireVsCodeApi: () => ({
      postMessage: (m: any) => { if (m.type !== 'log') sent.push(JSON.parse(JSON.stringify(m))); },
    }),
  });
  return {
    sent,
    $: (id: string) => byId(id)!,
    all: (selector: string) => root.querySelectorAll(selector),
    /** A message from the extension to the webview */
    receive: (message: unknown) => { for (const listener of onMessage) listener({ data: JSON.parse(JSON.stringify(message)) }); },
  };
}
