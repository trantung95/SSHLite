const { open } = require('./lib.js'); const m = require('./rec.js');
(async () => { const v = await open(); const { page } = v; const mid = (b) => [b.x + b.width / 2, b.y + b.height / 2];
 await v.pane('Port Forwards', false); await v.command('View: Toggle Primary Side Bar Visibility'); await v.command('View: Close All Editors'); await v.command('SSH Lite: Search in All Servers'); await v.sleep(2500);
 await page.mouse.move(406, 366); await page.mouse.down(); await page.mouse.move(470, 366, { steps: 6 }); await page.mouse.up(); await v.sleep(500);
 let f; for (const x of page.frames()) if (await x.evaluate(() => !!document.querySelector('#searchInput')).catch(() => false)) f = x;
 const find = async (t) => { const h = await f.evaluateHandle((s) => { const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) if (n.textContent.includes(s) && n.parentElement.getClientRects().length && n.parentElement.tagName !== 'SCRIPT') return n.parentElement; return null; }, t); return h.asElement() && h.asElement().boundingBox(); };
 const inp = await (await f.$('#searchInput')).boundingBox(); await m.moveTo(700, 480, 100); await v.sleep(800);
 const stop = m.start('search'); await v.sleep(900);
 await m.moveTo(inp.x + 90, inp.y + 12, 700); await m.click(); await m.typeSlow('TODO', 150); await v.sleep(300); await m.key('Return'); await v.sleep(2500);
 const c = await find('charge.py'); await m.moveTo(c.x + 30, c.y + c.height / 2, 800); await m.click(); await v.sleep(1100);
 // Two matches of the same file: each click opens it at its line.
 const match = async (t, wait) => { const r = await find(t); if (!r) throw new Error('match not found: ' + t); await m.moveTo(r.x + 60, r.y + r.height / 2, 500); await m.click(); await v.sleep(wait); };
 await match('use an idempotency', 2000);
 await m.moveTo(100, 46, 700); await m.click(); await v.sleep(900); await match('send a receipt', 2800);
 await stop(); await v.command('View: Toggle Primary Side Bar Visibility'); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
