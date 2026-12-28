const { open } = require('./lib.js');
(async () => { const v = await open(); const { page } = v; const R = 'Remote Files';
 await v.key('Escape'); await v.command('View: Close All Editors'); await v.pane('Hosts', false); await v.pane('Remote Files', true); await v.sleep(800);
 for (const h of ['shop-api-01', 'shop-db-01']) await v.rowClick(h, R);
 for (const f of ['apps', 'storefront', 'src']) await v.rowClick(f, R, { wait: 1500 });
 await v.rowClick('server.js', R, { wait: 33000 });
 const b = await (await (await v.row('server.js', R)).asElement().$('.label-name')).boundingBox(); // the name, not the buttons beside it
 await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button: 'right' }); await v.sleep(900);
 const m = await v.menu('Open Terminal Here'); await page.mouse.move(m.x + 60, m.y); await v.sleep(400); await v.shot('files'); await v.key('Escape'); await v.key('Escape');
 const a = await v.rowHover('storefront', R, 'Open Terminal'); await a.click(); await v.sleep(3500);
 await v.type('pm2 status'); await v.key('Enter'); await v.sleep(2500); await v.shot('terminal'); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
