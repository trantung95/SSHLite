const { open } = require('./lib.js');
(async () => { const v = await open(); const { page } = v;
 await v.command('Terminal: Kill the Active Terminal Instance'); await v.command('View: Close All Editors');
 await v.pane('Remote Files', false); await v.pane('Hosts', true); await v.pane('Port Forwards', true); await v.sleep(500);
 await v.command('SSH Lite: Forward Port'); await v.sleep(700);
 for (const [i, t] of ['shop-web-01', '3000', '', '8080'].entries()) { if (t) { if (i) await v.key('Control+a'); await v.type(t); } await v.sleep(300); await v.key('Enter'); await v.sleep(900); }
 await v.sleep(1500); await v.command('Simple Browser: Show'); await v.type('http://localhost:8080'); await v.key('Enter'); await v.sleep(4000); await v.shot('port-forward'); process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
