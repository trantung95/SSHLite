// Every feature of the user guide in docs/guide. Run: node guide.js add-host sudo ...
const { record } = require('./kit.js');
const H = 'Hosts', R = 'Remote Files', P = 'Port Forwards', A = 'Activity';
const HOME = '/home/node/my-project/';
const fold = async (g, view, ...keep) => { for (const h of ['shop-web-01', 'shop-api-01', 'shop-db-01', 'shop-media-01']) { const e = (await g.at(h, view)).asElement(); if (!e) continue; const open = await e.evaluate((x) => x.getAttribute('aria-expanded') === 'true'); if (open !== keep.includes(h)) await g.rowClick(h, view, { wait: 1200 }); } };
const expand = async (g, view, ...names) => { for (const n of names) { const e = (await g.at(n, view)).asElement(); if (!e) throw new Error('row ' + n); if (await e.evaluate((x) => x.getAttribute('aria-expanded') === 'false')) await g.rowClick(n, view, { wait: 1500 }); } };
// So that a scene can be recorded again.
const forget = async (g, name) => { if (!(await g.at(name, H)).asElement()) return; await g.right(name, H); await g.item('Remove Host', 1200); await g.button('Remove', 1500).catch(() => {}); };
// The server is asked only while VS Code cannot know which one is meant.
const which = async (g, wait) => { await g.pause(0.5); if ((await g.quick())?.includes('shop-web-01')) await g.pick('shop-web-01', wait); else await g.pause(1); };
const hosts = async (g) => { await g.stage(H); await forget(g, 'Test server'); await forget(g, 'Partner files'); await fold(g, H); await g.move(760, 420, 100); };
const files = async (g, ...path) => { await g.stage(R); await fold(g, R, 'shop-web-01'); if (!(await g.at('apps', R)).asElement()) { await g.tool(R, 'Go to Home'); await which(g, 2500); await g.pause(1.5); }
  for (const f of ['config', 'public', 'src', 'storefront', 'apps']) { const e = (await g.at(f, R)).asElement(); if (e && await e.evaluate((x) => x.getAttribute('aria-expanded') === 'true')) await g.rowClick(f, R, { wait: 700 }); }
  await expand(g, R, ...path); await g.move(760, 420, 100); };

module.exports = {
  'add-host': { before: hosts,
    during: async (g) => { await g.tool(H, 'Add SSH Host'); await g.pick('SSH / SFTP'); await g.write('Test server'); await g.enter(); await g.write('test.example.com'); await g.enter(); await g.pause(0.6); await g.enter(); await g.pick('Directly', 1500);
      await g.row('Test server', H); await g.row('Add User...', H); await g.write('deploy'); await g.enter(); await g.pick('Password'); await g.write('demo'); await g.enter(1500);
      await g.row('deploy', H); await g.button('Yes, Connect', 3500); await g.move(560, 300); } },
  'organize-hosts': { before: hosts,
    during: async (g) => { await g.tool(H, 'Filter Hosts'); await g.write('api'); await g.enter(1800); await g.tool(H, 'Clear Host Filter', 1200); await g.tool(H, 'View Hosts as List', 1600); await g.tool(H, 'View Hosts as Tree', 1200);
      await g.right('shop-web-01', H); await g.item('Set Tab Label'); await g.write('PRD'); await g.enter(1500); } },
  'add-ftp': { before: hosts,
    during: async (g) => { await g.tool(H, 'Add SSH Host'); await g.pick('FTP / FTPS'); await g.write('Partner files'); await g.enter(); await g.write('files.example.com'); await g.enter(); await g.pause(0.6); await g.enter(); await g.pick('Plain FTP', 1500);
      await g.row('Partner files', H); await g.row('Add User...', H); await g.write('media'); await g.enter(1200); await g.write('demo'); await g.enter(1500); await g.row('media', H); await g.pause(3); } },
  'sudo': { before: hosts,
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Enable Sudo Mode'); await g.write('demo'); await g.enter(2000); await g.over('shop-web-01', H); await g.pause(2); } },
  'manage-files': { before: (g) => files(g, 'apps', 'storefront', 'config'),
    during: async (g) => { await g.right('config', R); await g.item('New File', 1000); await g.write('notes.txt'); await g.enter(2500); await g.row('notes.txt', R); await g.m.key('F2'); await g.pause(0.8); await g.m.key('ctrl+a'); await g.write('release-notes.txt'); await g.enter(2000);
      await g.right('release-notes.txt', R); await g.item('Delete', 1200); await g.button('Delete Permanently', 2000); } },
  'upload-download': { before: async (g) => { await files(g, 'apps', 'storefront', 'public'); await g.right('public', R); await g.item('Refresh', 2500); await g.move(760, 420, 100); },
    during: async (g) => { await g.right('public', R); await g.item('Upload Files', 1200); await g.m.key('ctrl+a'); await g.write(HOME + 'holiday-banner.txt'); await g.enter(2500);
      await g.right('holiday-banner.txt', R); await g.item('Download File', 1200); await g.m.key('ctrl+a'); await g.write(HOME + 'banner-copy.txt'); await g.enter(2500); } },
  'import-export': { before: async (g) => { const fs = require('fs'); await g.stage(H); await fold(g, H); if (fs.existsSync(HOME + 'connections.json')) fs.unlinkSync(HOME + 'connections.json'); },
    during: async (g) => { const fs = require('fs'); await g.tool(H, 'Import / Export'); await g.item('Export Connections', 1500); await g.m.key('ctrl+a'); await g.write(HOME + 'connections.json'); await g.enter(2500);
      // The file of a colleague: one server has another port, so there is something to decide.
      fs.writeFileSync(HOME + 'from-colleague.json', fs.readFileSync(HOME + 'connections.json', 'utf8').replace(/("host": "shop-db-01",\s*"port": )22/, '$12222'));
      await g.tool(H, 'Import / Export'); await g.item('Import Connections', 1500); await g.m.key('ctrl+a'); await g.write(HOME + 'from-colleague.json'); await g.enter(3000);
      await g.webClick('Keep all current', 'button', 1500); await g.webClick('', 'input[type="checkbox"]', 1500); await g.webClick('Import selected', 'button', 2000); } },
  'copy-paste': { before: async (g) => { await files(g, 'apps', 'storefront', 'config'); await g.pane('Activity', false); await fold(g, R, 'shop-web-01', 'shop-api-01'); },
    during: async (g) => { await g.right('nginx.conf', R); await g.item('Copy', 1200); await g.row('shop-web-01', R); await g.pause(0.8); await expand(g, R, 'shop-api-01'); await g.right('apps', R); await g.item('Paste', 3000); await g.row('apps', R); await g.pause(1.5); await g.over('nginx.conf', R); await g.pause(2); } },
  'go-to-path': { before: (g) => files(g),
    during: async (g) => { await g.tool(R, 'Go to Path'); await which(g); await g.m.key('ctrl+a'); await g.write('/etc/nginx'); await g.enter(3000); await g.row('nginx.conf', R); await g.pause(3); await g.tool(R, 'Go to Home'); await which(g, 2500); await g.pause(1); } },
  'pin-folder': { before: async (g) => { await files(g, 'apps'); },
    during: async (g) => { await g.right('storefront', R); await g.item('Pin Folder', 1200); await g.button('Save', 1500).catch(() => g.enter(1500)); await g.pane(R, false); await g.pane(H, true); await g.pause(1);
      await expand(g, H, 'shop-web-01', 'deploy'); await g.pause(0.5); await g.row('storefront', H); await g.pause(2); await g.pane(R, true); } },
  'properties': { before: (g) => files(g, 'apps', 'storefront'),
    during: async (g) => { await g.right('server.js', R); await g.item('Properties', 3500); await g.button('OK', 600).catch(() => {}); } },
  'compare-local': { before: (g) => files(g, 'apps', 'storefront', 'config'),
    during: async (g) => { await g.right('app.json', R); await g.item('Diff with Local', 1500); await g.m.key('ctrl+a'); await g.write(HOME + 'app.json'); await g.enter(3500); } },
  'find-file': { before: (g) => files(g),
    during: async (g) => { await g.right('apps', R); await g.item('Index Folder', 3500); await g.icon('apps', R, 'Search Here', 3000); await g.webClick('', '#findFilesBtn', 900); await g.webClick('', '#useIndexBtn', 900); await g.webClick('', '#searchInput', 400); await g.m.typeSlow('cart', 120); await g.m.key('Return'); await g.pause(3); } },
  'terminal': { before: (g) => files(g, 'apps'),
    during: async (g) => { await g.icon('storefront', R, 'Open Terminal Here', 3500); await g.m.typeSlow('pm2 status', 80); await g.m.key('Return'); await g.pause(2.5); await g.m.typeSlow('tail -3 ~/logs/deploy-history.txt', 45); await g.m.key('Return'); await g.pause(1.5); } },
  'monitor': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.icon('shop-web-01', H, 'Monitor Server', 3500); await g.webClick('', '.row[data-arg="memory"]', 1800); await g.webClick('', '.row[data-arg="network"]', 1200); await g.webClick('Show open ports', 'button', 2500); await g.webClick('', '.row[data-arg="services"]', 2500); } },
  'diagnose': { before: async (g) => { await g.stage(H); await fold(g, H); }, // capture.sh keeps the processors busy meanwhile
    during: async (g) => { await g.icon('shop-web-01', H, 'Monitor Server', 4500); await g.move(...g.mid(await g.web('', '.verdict h2'))); await g.pause(2); await g.move(...g.mid(await g.web('Stop…', 'button'))); await g.pause(2); } },
  'monitor-all': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.tool(H, 'More Actions'); await g.item('Monitor All Connected Servers', 5000); await g.webClick('shop-web-01', 'button', 4000); } },
  'disk-space': { before: async (g) => { await g.stage(H, R); await fold(g, H); },
    during: async (g) => { await g.icon('shop-web-01', H, 'Monitor Server', 3500); await g.webClick('', '.row[data-arg="disk"]', 1500); await g.webClick('See what fills it', 'button', 6000); await g.webClick('usr/', 'button', 5000); await g.webClick('Show', '.scan td.act button', 3000); } },
  'processes': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Show Remote Processes', 2500); await g.m.typeSlow('nginx', 110); await g.pause(1); await g.m.key('Return'); await g.pause(2.2); await g.button('Cancel', 800); } },
  'services': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Manage Remote Service', 3000); await g.m.typeSlow('nginx', 110); await g.pause(1); await g.m.key('Return'); await g.pause(1); await g.pick('Status', 4000); } },
  'environment': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Show Remote Environment', 4000); } },
  'crontab': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Edit Remote Crontab', 3500); const w = await g.word('15'); await g.move(w.x + w.width / 2, w.y + w.height / 2); await g.m.click(2); await g.pause(0.4); await g.m.typeSlow('45', 150); await g.pause(0.6); await g.m.key('ctrl+s'); await g.pause(3); } },
  'ssh-key': { before: async (g) => { for (const f of ['shop-key', 'shop-key.pub']) require('fs').rmSync(HOME + f, { force: true }); await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.palette('SSH Tools: Generate SSH Key'); await g.pick('ed25519'); await g.m.key('ctrl+a'); await g.write('deploy@laptop'); await g.enter(); await g.m.key('ctrl+a'); await g.write(HOME + 'shop-key'); await g.enter(1200); await g.enter(3000);
      await g.right('shop-web-01', H); await g.item('Push Public Key', 1500); await g.m.key('ctrl+a'); await g.write(HOME + 'shop-key.pub'); await g.enter(3000); } },
  'snippets': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.palette('SSH Tools: Add Snippet'); await g.write('Restart storefront'); await g.enter(); await g.write('pm2 restart storefront'); await g.enter(1500); await g.right('shop-web-01', H); await g.item('Run Snippet', 1800); await g.pick('Disk usage', 3500); } },
  'batch': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.palette('SSH Tools: Batch Command'); await g.pause(1); await g.enter(1200); await g.write('uptime -p; df -h / | tail -1'); await g.enter(1500); await g.button('Run', 4000); } },
  'local-script': { before: async (g) => { await g.stage(H); await fold(g, H); },
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Run Local Script', 1500); await g.m.key('ctrl+a'); await g.write(HOME + 'check-disk.sh'); await g.enter(4000); } },
  'port-forward': { before: async (g) => { await g.stage(P); },
    during: async (g) => { await g.tool(P, 'Create Port Forward'); await g.pick('Open a server port'); await g.pick('shop-web-01'); await g.m.key('ctrl+a'); await g.write('3000'); await g.enter(); await g.pause(0.5); await g.enter(); await g.m.key('ctrl+a'); await g.write('8080'); await g.enter(2500);
      await g.command('Simple Browser: Show'); await g.m.typeSlow('http://localhost:8080', 40); await g.enter(3500);
      const row = 'localhost:8080 → shop-web-01:3000'; const name = (await g.at(row, P)).asElement() ? row : 'localhost:8080'; await g.icon(name, P, 'Stop Port Forward', 2000); } },
  'reverse-forward': { before: async (g) => { require('http').createServer((_q, r) => r.end('Hello from my computer\n')).listen(5173, '127.0.0.1').unref(); await files(g); await g.pane(P, true); },
    during: async (g) => { await g.tool(P, 'Create Port Forward'); await g.pick('Let the server reach'); await g.pick('shop-web-01'); await g.write('5173'); await g.enter(); await g.pause(0.5); await g.enter(); await g.m.key('ctrl+a'); await g.write('9000'); await g.enter(2500);
      await g.icon('shop-web-01', R, 'Open Terminal', 3000); await g.m.typeSlow('curl localhost:9000', 70); await g.m.key('Return'); await g.pause(3); } },
  'socks-proxy': { before: async (g) => { await g.stage(P); },
    during: async (g) => { await g.tool(P, 'Create Port Forward'); await g.pick('Browse through this server'); await g.pick('shop-web-01'); await g.pause(0.8); await g.enter(2500);
      await g.palette('Terminal: Create New Terminal', 2500); await g.m.typeSlow('curl --proxy socks5h://localhost:1080 http://shop-web-01/ | head -6', 40); await g.m.key('Return'); await g.pause(3); } },
  'jump-host': { before: hosts,
    during: async (g) => { await g.right('shop-db-01', H); await g.item('Set Connection Route', 1200); await g.pick('Through a jump host', 1200); await g.pick('shop-web-01', 2500); await g.button('Disconnect and Change', 2500);
      await expand(g, H, 'shop-db-01'); await g.over('shop-db-01', H); await g.pause(2); await g.row('deploy', H); await g.button('Yes, Connect', 3500); await g.over('shop-db-01', H); await g.pause(2); } },
  'proxy': { before: hosts,
    during: async (g) => { await g.right('shop-api-01', H); await g.item('Set Connection Route', 1200); await g.pick('Through a proxy', 1200); await g.write('http://proxy.example.com:3128'); await g.enter(2500); await g.button('Disconnect and Change', 2500);
      await expand(g, H, 'shop-api-01'); await g.row('deploy', H); await g.button('Yes, Connect', 3500); await g.over('shop-api-01', H); await g.pause(2); } },
  'server-groups': { before: hosts,
    during: async (g) => { await g.right('shop-web-01', H); await g.item('Move to Group', 1000); await g.pick('New group'); await g.write('Production'); await g.enter(1800); await g.right('shop-db-01', H); await g.item('Move to Group', 1000); await g.pick('Production', 1800);
      await g.right('Production', H); await g.item('Run Command on Group', 1500); await g.write('uptime -p; df -h / | tail -1'); await g.enter(1500); await g.button('Run', 4000); } },
  'import-programs': { before: async (g) => { const fs = require('fs'); const d = '/home/node/.config/filezilla/'; fs.mkdirSync(d, { recursive: true }); const site = (n, h, port, protocol, user) => `<Server><Host>${h}</Host><Port>${port}</Port><Protocol>${protocol}</Protocol><User>${user}</User><Logontype>2</Logontype><Name>${n}</Name></Server>`;
      fs.writeFileSync(d + 'sitemanager.xml', `<?xml version="1.0"?><FileZilla3><Servers><Folder>Partners${site('Print shop', 'print.example.com', 22, 1, 'orders')}${site('Warehouse', 'warehouse.example.com', 2222, 1, 'shop')}</Folder></Servers></FileZilla3>`); await hosts(g); },
    during: async (g) => { await g.tool(H, 'Import / Export'); await g.item('Import from PuTTY', 1200); await g.pick('FileZilla', 1200); await g.pick('sitemanager.xml', 3500); await g.webClick('Import selected', 'button', 3000); await g.move(200, 200); await g.pause(1.5); } },
  'permissions': { before: (g) => files(g, 'apps', 'storefront', 'config'),
    during: async (g) => { await g.right('app.json', R); await g.item('Change Permissions', 1800); await g.pick('Others: read', 1500); await g.button('OK', 2500).catch(() => g.enter(2500)); await g.right('app.json', R); await g.item('Properties', 3500); await g.button('OK', 600).catch(() => {}); } },
  'follow-log': { before: (g) => files(g, 'logs'),
    during: async (g) => { await g.right('storefront.log', R); await g.item('Follow Log', 13000); } },
  'archives': { before: async (g) => { await files(g, 'apps', 'storefront'); },
    during: async (g) => { await g.right('public', R); await g.item('Compress', 1800); await g.enter(3500); await g.right('public.tar.gz', R); await g.item('Extract Here', 3500); await g.over('public.tar.gz', R); await g.pause(1.5); } },
  'activity': { before: async (g) => { await files(g, 'apps', 'storefront'); await g.pane(A, true); },
    during: async (g) => { await g.show('README.md', R); await g.row('README.md', R); await g.pause(2); await g.tool(A, 'Toggle Grouping', 2000); await g.palette('SSH Lite: Show Audit Log', 3000); } },
  'backups': { before: (g) => files(g, 'apps', 'storefront', 'config'),
    during: async (g) => { await g.row('app.json', R); await g.pause(2); const w = await g.word('USD'); await g.move(w.x + w.width / 2, w.y + w.height / 2); await g.m.click(2); await g.m.typeSlow('EUR', 130); await g.m.key('ctrl+s'); await g.pause(2.5);
      await g.right('app.json', R); await g.item('Show Server Backups', 2500); await g.enter(1200); await g.pick('View Diff', 3500); } },
  'pixel-coder': { before: (g) => g.stage('Support SSH Lite'),
    during: async (g) => { await g.move(180, 300); await g.pause(6); } },
};
if (require.main === module) record(module.exports, process.argv.slice(2));
