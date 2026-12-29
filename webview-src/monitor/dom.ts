// webview-src/monitor/dom.ts
//
// Builds elements and moves an existing page to a new state. Text from the server only ever
// becomes a text node or an attribute value, never markup.

export type Child = Node | string | null | undefined | false | Child[];
type Value = string | number | boolean | null | undefined;
export type Attributes = Record<string, Value | Record<string, string>>;

const SVG = new Set(['svg', 'path', 'circle', 'line', 'title']);

function append(parent: Element, child: Child): void {
  if (Array.isArray(child)) {
    child.forEach((c) => append(parent, c));
  } else if (child) {
    parent.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
}

/**
 * h('button', { class: 'btn', disabled: true }, 'Stop'). An attribute that is false, null or
 * undefined is left out. `style` is an object: the content security policy refuses the attribute.
 */
export function h(tag: string, attributes: Attributes | null, ...children: Child[]): HTMLElement {
  const el = (SVG.has(tag) ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)) as HTMLElement;
  append(el, children);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value === null || value === undefined || value === false) { continue; }
    if (typeof value === 'object') {
      Object.assign(el.style, value);
    } else if (name === 'value') {
      (el as HTMLSelectElement).value = String(value); // after the options: it selects one of them
    } else {
      el.setAttribute(name, value === true ? '' : String(value));
    }
  }
  return el;
}

const isText = (node: Node): boolean => node.nodeType === 3;
const keyOf = (node: Node): string | null => (isText(node) ? null : (node as Element).getAttribute('data-key'));

function patchChildren(old: Element, next: Element): void {
  const keyed = new Map<string, ChildNode>();
  const loose: ChildNode[] = [];
  for (const child of old.childNodes) {
    const key = keyOf(child);
    if (key === null) { loose.push(child); } else { keyed.set(key, child); }
  }
  const wanted = [...next.childNodes].map((child) => {
    const key = keyOf(child);
    const at = key === null ? loose.findIndex((o) => o.nodeName === child.nodeName) : -1;
    const match = key === null ? loose.splice(0, at + 1).pop() : keyed.get(key);
    if (!match || match.nodeName !== child.nodeName) { return child; }
    patch(match, child);
    return match;
  });
  // What is gone goes first, so that the nodes that stay do not have to move: moving takes the focus away.
  const stays = new Set(wanted);
  for (const child of [...old.childNodes]) { if (!stays.has(child)) { child.remove(); } }
  let at = old.firstChild;
  for (const child of wanted) {
    if (at && child === at.nextSibling) {
      // `at` belongs further down: moving that one leaves all the others alone.
      at.remove();
      at = child;
    }
    if (child === at) { at = at.nextSibling; } else { old.insertBefore(child, at); }
  }
}

/** Makes `old` look like `next`. Nodes stay the same where they can; elements with data-key are matched by it. */
export function patch(old: Node, next: Node): void {
  if (isText(old)) {
    if (old.nodeValue !== next.nodeValue) { old.nodeValue = next.nodeValue; }
    return;
  }
  // Most lines of a long list do not change, and the browser compares them much faster.
  if (old.nodeName === 'TR' && old.isEqualNode(next)) { return; }
  const from = old as HTMLElement;
  const to = next as HTMLElement;
  for (const { name } of [...from.attributes]) {
    if (name !== 'style' && !to.hasAttribute(name)) { from.removeAttribute(name); }
  }
  for (const { name, value } of [...to.attributes]) {
    if (name !== 'style' && from.getAttribute(name) !== value) { from.setAttribute(name, value); }
  }
  if (from.style.cssText !== to.style.cssText) { from.style.cssText = to.style.cssText; }
  patchChildren(from, to);
  if (from.nodeName.toLowerCase() === 'select') {
    const [select, wanted] = [from, to] as unknown as HTMLSelectElement[];
    if (select.value !== wanted.value) { select.value = wanted.value; }
  }
}

/** patch() for the whole page: whoever had the keyboard focus keeps it. */
export function update(root: HTMLElement, next: HTMLElement): void {
  const active = document.activeElement as HTMLElement | null;
  const focused = active && active !== document.body && root.contains(active) ? active : null;
  const homes: HTMLElement[] = [];
  for (let el = focused?.closest<HTMLElement>('.home'); el; el = el.parentElement?.closest<HTMLElement>('.home')) { homes.push(el); }
  patch(root, next);
  // Without hasFocus() an update would pull the focus out of the terminal the user types in.
  if (!focused || !document.hasFocus()) { return; }
  const target = root.contains(focused) && !focused.hasAttribute('disabled') ? focused
    : homes.find((el) => root.contains(el)) ?? root.querySelector<HTMLElement>('.home');
  if (target && document.activeElement !== target) { target.focus({ preventScroll: true }); }
}
