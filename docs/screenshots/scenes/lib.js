// Drives the real VS Code window over the Chrome DevTools Protocol.
const puppeteer = require('/home/node/node_modules/puppeteer-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function open() {
  const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9222', defaultViewport: null });
  const pages = await browser.pages();
  const page = pages.find((p) => p.url().includes('workbench.html'));
  const key = async (k) => { const parts = k.split('+'); const last = parts.pop(); for (const m of parts) await page.keyboard.down(m); await page.keyboard.press(last); for (const m of parts.reverse()) await page.keyboard.up(m); await sleep(250); };
  const type = async (t) => { await page.keyboard.type(t, { delay: 12 }); await sleep(250); };
  const command = async (title) => { await key('F1'); await type(title); await sleep(500); await key('Enter'); await sleep(900); };
  // Row of a tree in the side bar, found by its visible label.
  const row = async (text, view) => page.evaluateHandle((t, v) => {
    const panes = [...document.querySelectorAll('.pane')].filter((p) => !v || p.querySelector('.pane-header')?.textContent.trim().toLowerCase().startsWith(v.toLowerCase()));
    for (const p of panes) for (const r of p.querySelectorAll('.monaco-list-row')) { const l = r.querySelector('.label-name'); if (l && l.textContent.trim() === t) return r; }
    return null; }, text, view);
  const box = async (h) => { const e = h.asElement(); if (!e) throw new Error('row not found'); return e.boundingBox(); };
  const rowClick = async (text, view, opts = {}) => { const b = await box(await row(text, view)); await page.mouse.click(b.x + Math.min(b.width * 0.35, 110), b.y + b.height / 2, opts); await sleep(opts.wait || 900); };
  const rowHover = async (text, view, action) => { const h = await row(text, view); const b = await box(h); await page.mouse.move(b.x + 60, b.y + b.height / 2); await sleep(500);
    if (action) { const a = await h.asElement().$(`.actions [aria-label^="${action}"], .actions [title^="${action}"]`); const c = await a.boundingBox(); await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2); await sleep(300); return a; } };
  const menu = async (label) => { let found = null; for (let n = 0; !found && n < 20; n++) { if (n) await sleep(500); found = await page.evaluate((l) => { const roots = [document, ...[...document.querySelectorAll('.shadow-root-host')].map((h) => h.shadowRoot).filter(Boolean)]; for (const exact of [true, false]) for (const r of roots) for (const i of r.querySelectorAll('.monaco-menu .action-item')) { const t = i.querySelector('.action-label'); if (t && (exact ? t.textContent.trim() === l : t.textContent.trim().startsWith(l))) { const b = i.getBoundingClientRect(); return { x: b.x + 40, y: b.y + b.height / 2 }; } } return null; }, label); } if (!found) throw new Error('menu item not found: ' + label); return found; };
  const inSshLite = () => page.evaluate(() => [...document.querySelectorAll('.pane-header')].some((h) => h.textContent.trim().startsWith('Remote Files')));
  const sidebar = async () => { if (!(await inSshLite())) { await (await page.waitForSelector('.activitybar [aria-label^="SSH Lite"]', { timeout: 60000 })).click(); await sleep(2500); } };
  // Open or fold a section of the side bar.
  const pane = async (name, open) => { const h = (await page.evaluateHandle((n) => [...document.querySelectorAll('.pane-header')].find((e) => e.textContent.trim().startsWith(n)) || null, name)).asElement(); if (!h) throw new Error('no section ' + name);
    if ((await h.evaluate((e) => e.classList.contains('expanded'))) !== open) { await h.click({ offset: { x: 10, y: 11 } }); await sleep(500); } };
  // Click a button of a dialog drawn by VS Code.
  const dialog = async (label) => { const b = (await page.evaluateHandle((l) => [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find((e) => e.textContent.includes(l)) || null, label)).asElement(); if (b) await b.click(); return !!b; };
  const shot = async (name, clip) => { await page.screenshot({ path: `/home/node/out/${name}.png`, ...(clip ? { clip } : {}) }); console.log('shot', name); };
  return { browser, page, sleep, key, type, command, row, rowClick, rowHover, menu, sidebar, pane, dialog, shot };
}
module.exports = { open, sleep };
