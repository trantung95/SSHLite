// Records one feature of the user guide: smooth real pointer, real typing, one GIF per file.
const { open, sleep } = require('./lib.js');
const m = require('./rec.js');
const mid = (b) => [b.x + b.width / 2, b.y + b.height / 2];

async function kit() {
  const v = await open(); const { page } = v;
  const until = async (find, what, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const r = await find().catch(() => null); if (r) return r; } throw new Error('not found: ' + what); };
  const settled = async (find, what, ms) => { let a = await until(find, what, ms); for (let i = 0; i < 12; i++) { await sleep(150); const b = await until(find, what, ms); if (Math.abs(a.y - b.y) < 1 && Math.abs(a.x - b.x) < 1) return b; a = b; } return a; };
  const rowBox = (text, view) => async () => { const e = (await v.row(text, view)).asElement(); return e && e.boundingBox(); };
  // Bring a row that is scrolled out of its list back into view.
  const show = async (text, view) => { for (let i = 0; i < 12 && !(await v.row(text, view)).asElement(); i++) { const p = await paneBox(view); await page.mouse.move(p.x + 80, p.y + p.height / 2); await page.mouse.wheel({ deltaY: i < 6 ? 150 : -300 }); await sleep(300); } };
  const paneBox = (view) => page.evaluate((n) => { const p = [...document.querySelectorAll('.pane')].find((e) => e.querySelector('.pane-header')?.textContent.trim().startsWith(n)); const b = p.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; }, view);
  const g = { ...v, at: v.row, m, until, mid, show,
    pause: (s = 1) => sleep(s * 1000),
    move: (x, y, ms = 600) => m.moveTo(x, y, ms),
    over: async (text, view) => { const b = await settled(rowBox(text, view), text); await m.moveTo(b.x + Math.min(b.width * 0.35, 100), b.y + b.height / 2, 700); return b; },
    row: async (text, view, n = 1) => { await g.over(text, view); await m.click(n); await sleep(700); },
    right: async (text, view) => { await g.over(text, view); m.xdo('click', 3); await sleep(900); },
    item: async (label, wait = 900) => { const p = await v.menu(label); await m.moveTo(p.x + 30, p.y, 700); await sleep(350); await m.click(); await sleep(wait); },
    // Inline icon of a tree row.
    icon: async (text, view, aria, wait = 900) => { await g.over(text, view); await sleep(300);
      const b = await until(async () => { const e = await (await v.row(text, view)).asElement().$(`.actions [aria-label^="${aria}"]`); return e && e.boundingBox(); }, 'icon ' + aria); await m.moveTo(...mid(b), 600); await sleep(500); await m.click(); await sleep(wait); },
    // Icon in the title bar of a section.
    tool: async (view, aria, wait = 900) => { const p = await paneBox(view); await m.moveTo(p.x + 60, p.y + 11, 600); await sleep(300);
      const b = await until(() => page.evaluate((n, a) => { const h = [...document.querySelectorAll('.pane-header')].find((e) => e.textContent.trim().startsWith(n)); const e = h?.querySelector(`.actions [aria-label^="${a}"]`); const r = e?.getBoundingClientRect(); return r?.width ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; }, view, aria), 'tool ' + aria);
      await m.moveTo(...mid(b), 500); await sleep(500); await m.click(); await sleep(wait); },
    // Button by its visible text or label, anywhere in the window.
    button: async (label, wait = 900) => { const b = await settled(() => page.evaluate((l) => { for (const e of document.querySelectorAll(document.querySelector('.monaco-dialog-box') ? '.monaco-dialog-box .monaco-button' : '.monaco-button, .notifications-toasts .monaco-text-button, .codelens-decoration a, .actions a, .action-label')) { const r = e.getBoundingClientRect(); if (r.width && ((e.textContent || '').trim().startsWith(l) || (e.getAttribute('aria-label') || '').startsWith(l))) return { x: r.x, y: r.y, width: r.width, height: r.height }; } return null; }, label), 'button ' + label); await m.moveTo(...mid(b), 700); await sleep(400); await m.click(); await sleep(wait); },
    // Entry of a quick pick, chosen with the pointer.
    pick: async (label, wait = 900) => { const b = await settled(() => page.evaluate((l) => { for (const e of document.querySelectorAll('.quick-input-widget .monaco-list-row')) { const r = e.getBoundingClientRect(); if (r.width && e.textContent.replace(/\s+/g, ' ').trim().includes(l)) return { x: r.x, y: r.y, width: r.width, height: r.height }; } return null; }, label), 'pick ' + label); await m.moveTo(b.x + 110, b.y + b.height / 2, 600); await sleep(350); await m.click(); await sleep(wait); },
    quick: () => page.evaluate(() => { const w = document.querySelector('.quick-input-widget'); return w && w.offsetHeight ? w.innerText + ' | ' + (w.querySelector('input.input')?.placeholder || '') + ' | ' + (w.querySelector('input.input')?.value || '') : null; }),
    write: async (t, wait = 500) => { await until(g.quick, 'input box'); await sleep(350); await m.typeSlow(t, 60); await sleep(wait); },
    enter: async (wait = 900) => { await m.key('Return'); await sleep(wait); },
    palette: async (t, wait = 1200) => { await m.key('ctrl+shift+p'); await sleep(500); await m.typeSlow(t, 45); await sleep(800); await m.key('Return'); await sleep(wait); },
    // First visible place of a text inside a webview: returns window coordinates.
    web: async (text, sel) => settled(async () => { for (const f of page.frames()) { const h = await f.evaluateHandle((s, q) => { if (q) return [...document.querySelectorAll(q)].find((e) => e.getClientRects().length && (!s || e.textContent.includes(s))) || null; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) if (n.textContent.includes(s) && n.parentElement.getClientRects().length && !['SCRIPT', 'STYLE'].includes(n.parentElement.tagName)) return n.parentElement; return null; }, text, sel).catch(() => null); const e = h?.asElement(); const u = f.url(); if (e && u.includes('vscode-webview')) { const b = await e.boundingBox(); if (b && b.width) return b; } } return null; }, `webview ${text || sel}`),
    webClick: async (text, sel, wait = 900) => { const b = await g.web(text, sel); await m.moveTo(b.x + Math.min(b.width / 2, 120), b.y + b.height / 2, 700); await sleep(350); await m.click(); await sleep(wait); },
    // Place of a word in the visible text editor.
    word: (w) => settled(() => page.evaluate((t) => { for (const s of document.querySelectorAll('.monaco-editor .view-line span span')) { const i = s.textContent.indexOf(t); if (i >= 0 && s.firstChild) { const r = document.createRange(); r.setStart(s.firstChild, i); r.setEnd(s.firstChild, i + t.length); const b = r.getBoundingClientRect(); if (b.width) return { x: b.x, y: b.y, width: b.width, height: b.height }; } } return null; }, w), 'word ' + w),
    // Clean window with only the named sections open.
    stage: async (...sections) => { for (let i = 0; i < 3; i++) await v.key('Escape'); await v.command('View: Close All Editors'); await v.command('Notifications: Clear All Notifications'); // The command exists only while the panel is open; otherwise the palette would run another one.
      if (await page.evaluate(() => { const p = document.querySelector('.part.panel'); return !!p && p.getBoundingClientRect().height > 10; })) await v.command('View: Hide Panel'); await v.key('Escape'); await v.sidebar(); for (const n of ['Support SSH Lite', 'Hosts', 'Remote Files', 'Activity', 'Port Forwards']) await v.pane(n, sections.includes(n)); await m.moveTo(760, 420, 100); await sleep(900); },
  };
  return g;
}
// guide.js name...: records these scenes one after another. A failed scene leaves out/failed-<name>.png.
async function record(scenes, names) {
  const g = await kit(); let bad = 0;
  for (const name of names) { let stop;
    try { await scenes[name].before(g); stop = m.start(name); await sleep(900); await scenes[name].during(g); await sleep(1800); await stop(); console.log('recorded', name); }
    catch (e) { bad++; console.error('FAILED', name, e.message); if (stop) await stop(); await g.shot('failed-' + name).catch(() => {}); for (let i = 0; i < 4; i++) await g.key('Escape'); } }
  process.exit(bad ? 1 : 0);
}
module.exports = { kit, record };
