const { open } = require('./lib.js'); const m = require('./rec.js'); const R = 'Remote Files';
(async () => { const v = await open(); const { page } = v; const mid = (b) => [b.x + b.width / 2, b.y + b.height / 2];
 await v.command('SSH Lite: Clear Filename Filter'); await v.command('Notifications: Clear All Notifications'); await v.command('View: Close All Editors'); await v.pane('Hosts', false); await v.pane('Port Forwards', false); await v.pane(R, true); await v.sleep(700);
 if (!(await v.row('index.html', R)).asElement()) await v.rowClick('public', R, { wait: 1500 });
 await v.rowClick('package.json', R, { wait: 2500 });
 await v.command('Simple Browser: Show'); await v.type('http://localhost:8080'); await v.key('Enter'); await v.sleep(3000);
 await v.command('View: Move Editor into Below Group'); await v.sleep(1500);
 await v.command('View: Focus First Editor Group'); await v.sleep(32000);
 // text position inside the visible editor
 const word = (w) => page.evaluate((t) => { for (const s of document.querySelectorAll('.monaco-editor .view-line span span')) { const i = s.textContent.indexOf(t); if (i >= 0 && s.firstChild) { const r = document.createRange(); r.setStart(s.firstChild, i); r.setEnd(s.firstChild, i + t.length); const b = r.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; } } return null; }, w);
 await m.moveTo(620, 260, 100); await v.sleep(1500);
 const stop = m.start('demo'); await v.sleep(1300);
 const f = await (await v.row('index.html', R)).asElement().boundingBox(); await m.moveTo(150, f.y + 11, 800); await m.click(); await v.sleep(1500);
 const w = await word('Summer'); if (!w) throw new Error('word not found'); await m.moveTo(...mid(w), 800); await m.click(2); await v.sleep(500);
 await m.typeSlow('Winter', 120); await v.sleep(500); await m.key('ctrl+s'); await v.sleep(1600);
 const b = await page.evaluate(() => { const e = [...document.querySelectorAll('[aria-label^="Reload"], [aria-label^="Refresh"]')].map((x) => x.getBoundingClientRect()).find((r) => r.y > 340 && r.x > 380 && r.width); return e && { x: e.x, y: e.y, width: e.width, height: e.height }; });
 console.log('reload', JSON.stringify(b)); await m.moveTo(...(b ? mid(b) : [455, 400]), 800); await m.click(); await v.sleep(700); await m.moveTo(700, 545, 700); await v.sleep(2000);
 await stop(); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
