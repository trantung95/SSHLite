const { open } = require('./lib.js'); const m = require('./rec.js'); const R = 'Remote Files';
(async () => { const v = await open(); const { page } = v; const mid = (b) => [b.x + b.width / 2, b.y + b.height / 2];
 await v.command('View: Close All Editors'); 
 await v.sidebar(); await v.pane('Hosts', false); await v.pane(R, true); await v.sleep(800);
 await v.command('SSH Lite: Clear Filename Filter'); await v.sleep(1500); await v.rowClick('server.js', R); await v.sleep(33000);
 await m.moveTo(700, 420, 100); await v.sleep(500);
 const h = await v.row('shop-web-01', R); const b = await h.asElement().boundingBox();
 const stop = m.start('filter'); await v.sleep(900);
 await m.moveTo(b.x + 90, b.y + b.height / 2, 700); await v.sleep(400);
 const a = await h.asElement().$('.actions [aria-label^="Filter"]'); if (!a) { console.log(await h.asElement().$$eval('.actions a', (x) => x.map((e) => e.getAttribute('aria-label')))); throw new Error('no filter button'); }
 await m.moveTo(...mid(await a.boundingBox()), 600); await v.sleep(300); await m.click(); await v.sleep(900);
 await m.typeSlow('config', 170); await v.sleep(500); await m.key('Return'); await v.sleep(700); await m.moveTo(560, 400, 800); await v.sleep(3000);
 await stop(); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
