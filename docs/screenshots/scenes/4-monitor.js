const { open } = require('./lib.js');
(async () => { const v = await open(); const { page } = v;
 await v.command('Terminal: Kill the Active Terminal Instance'); await v.command('View: Close All Editors'); await v.pane('Remote Files', false); await v.pane('Hosts', true); await v.sleep(700);
 const a = await v.rowHover('shop-web-01', 'Hosts', 'Monitor'); await a.click(); await v.sleep(1200); await v.key('Enter'); await v.sleep(6000);
 await v.shot('monitor'); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
