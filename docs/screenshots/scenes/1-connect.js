const { open } = require('./lib.js');
(async () => { const v = await open(); const { page } = v;
 await v.sidebar(); for (const n of ['Support SSH Lite', 'Remote Files', 'Activity', 'Port Forwards']) await v.pane(n, false);
 await v.pane('Hosts', true); await v.sleep(1500);
 for (const [host, user] of [['shop-web-01','deploy'],['shop-api-01','deploy'],['shop-db-01','deploy']]) {
   await v.rowClick(host, 'Hosts');
   await v.rowClick(user, 'Hosts', { wait: 1500 }); await v.type('demo'); await v.key('Enter'); await v.sleep(1500);
   console.log(host, 'key question:', await v.dialog('Yes, Connect')); await v.sleep(2500);
   await v.rowClick(host, 'Hosts').catch(() => {}); } // fold it again
 await v.pane('Remote Files', true); await v.sleep(2500); process.exit(0);
})().catch(async e => { console.error(e.message); process.exit(1); });
