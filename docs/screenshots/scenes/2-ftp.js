const { open } = require('./lib.js');
(async () => { const v = await open(); const { page } = v; await v.key('Escape'); await v.sidebar(); await v.pane('Remote Files', false);
 await v.rowClick('shop-media-01', 'Hosts'); await v.rowClick('media', 'Hosts', { wait: 1500 }); await v.type('demo'); await v.key('Enter'); await v.sleep(4000);
 // wider side bar
 await page.mouse.move(329.5, 500); await page.mouse.down(); await page.mouse.move(380, 500, { steps: 5 }); await page.mouse.up(); await v.sleep(500);
 await v.pane('Remote Files', true); await v.pane('Hosts', false); await v.sleep(800); process.exit(0); })().catch(e => { console.error(e.message); process.exit(1); });
