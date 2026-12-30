#!/bin/bash
# Files of the demo servers. Runs as the "deploy" user while the image is built.
#   setup-files.sh web | api | db
set -eu
w() { mkdir -p "$(dirname "$1")"; cat > "$1"; }
cat >> ~/.bashrc <<'X'
PS1='\[\e[1;32m\]\u@\h\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ '
X

case "$1" in
web)
  P=~/apps/storefront
  w $P/server.js <<'X'
const http = require('http');
const routes = require('./src/routes');
const config = require('./config/app.json');

// TODO: add rate limiting before the summer sale
const server = http.createServer((req, res) => {
  const started = Date.now();
  const handler = routes[req.url] || routes.notFound;
  handler(req, res);
  console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
});

server.listen(config.port, () => {
  console.log(`storefront listening on port ${config.port}`);
});
X
  w $P/src/routes.js <<'X'
const fs = require('fs');
const path = require('path');
const { cartTotal } = require('./cart');

const page = (file, type) => (req, res) => {
  res.writeHead(200, { 'Content-Type': type });
  fs.createReadStream(path.join(__dirname, '../public', file)).pipe(res);
};
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

module.exports = {
  '/': page('index.html', 'text/html; charset=utf-8'),
  '/styles.css': page('styles.css', 'text/css'),
  '/health': (req, res) => json(res, 200, { ok: true }),
  '/cart': (req, res) => json(res, 200, { total: cartTotal([]) }),
  // TODO: return 503 while the payments service is down
  '/checkout': (req, res) => json(res, 200, { status: 'pending' }),
  notFound: (req, res) => json(res, 404, { error: 'not found' }),
};
X
  w $P/src/cart.js <<'X'
// TODO: apply discount codes
// TODO: add the shipping costs
exports.cartTotal = (items) =>
  items.reduce((sum, item) => sum + item.price * item.quantity, 0);
X
  w $P/src/worker.js <<'X'
// Sends queued order emails. Checks the shop is up before every batch.
const http = require('http');
const { port } = require('../config/app.json');

setInterval(() => {
  http.get({ port, path: '/health' }, (res) => {
    res.resume();
    console.log(`health ${res.statusCode}, queue empty`);
  }).on('error', (error) => console.error(error.message));
}, 5000);
X
  w $P/config/app.json <<'X'
{
  "port": 3000,
  "currency": "USD",
  "sessionMinutes": 30,
  "features": {
    "guestCheckout": true,
    "giftCards": false
  }
}
X
  w $P/config/nginx.conf <<'X'
server {
  listen 80;
  server_name shop.example.com;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_read_timeout 30s;
  }
}
X
  w $P/ecosystem.config.js <<'X'
module.exports = {
  apps: [
    { name: 'storefront', script: 'server.js', instances: 2, exec_mode: 'cluster', merge_logs: true, out_file: '/home/deploy/logs/storefront.log' },
    { name: 'order-emails', script: 'src/worker.js' },
  ],
};
X
  w $P/package.json <<'X'
{
  "name": "storefront",
  "version": "3.4.0",
  "scripts": { "start": "pm2 start ecosystem.config.js" }
}
X
  w $P/public/index.html <<'X'
<!doctype html>
<html lang="en">
  <head><title>Shop</title><link rel="stylesheet" href="styles.css"></head>
  <body>
    <header><b>Corner Shop</b><span>Cart (0)</span></header>
    <h1>Summer sale</h1>
    <ul>
      <li><i>☕</i>Coffee mug<b>$12</b></li>
      <li><i>👜</i>Tote bag<b>$18</b></li>
      <li><i>📓</i>Notebook<b>$9</b></li>
    </ul>
  </body>
</html>
X
  w $P/public/styles.css <<'X'
body { margin: 0; font-family: system-ui; background: #fff8ef; color: #2b2118; }
header { display: flex; justify-content: space-between; padding: 18px 28px; background: #2b2118; color: #fff8ef; }
h1 { margin: 28px 28px 8px; }
ul { display: flex; gap: 18px; padding: 10px 28px; list-style: none; }
li { flex: 1; padding: 18px; background: #fff; border-radius: 12px; box-shadow: 0 2px 8px #0002; }
li i { display: block; font-size: 52px; font-style: normal; }
li b { display: block; margin-top: 6px; }
X
  w $P/README.md <<'X'
# Storefront

Run `npm start` on the server. Settings are in `config/app.json`.
X
  ;;
api)
  P=~/apps/payments-api
  w $P/main.py <<'X'
from handlers import charge, refund

ROUTES = {"/charge": charge.create, "/refund": refund.create}

# TODO: verify webhook signatures
X
  w $P/handlers/charge.py <<'X'
# TODO: read the limit from config/settings.ini
LIMIT = 500_000


def create(order_id: str, amount: int) -> dict:
    # TODO: use an idempotency key so a retry cannot charge twice
    if amount > LIMIT:
        return {"order": order_id, "status": "declined"}
    # TODO: send a receipt to the customer
    return {"order": order_id, "amount": amount, "status": "charged"}
X
  w $P/handlers/refund.py <<'X'
def create(order_id: str) -> dict:
    return {"order": order_id, "status": "refunded"}
X
  w $P/config/settings.ini <<'X'
[server]
port = 8080
workers = 4
X
  ;;
db)
  P=~/apps/shop-db
  w $P/schema/orders.sql <<'X'
CREATE TABLE orders (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  -- TODO: store the currency too
  total_cents INTEGER NOT NULL
);
-- TODO: add an index on customer_id
X
  w $P/schema/customers.sql <<'X'
CREATE TABLE customers (
  id BIGSERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL
);
X
  w $P/scripts/backup.sh <<'X'
#!/bin/bash
# TODO: copy the dump to a second location
pg_dump -Fc shop > "$HOME/backups/shop-$(date +%F).dump"
X
  ;;
esac

# Seven days of logs, so that filtering and searching have something to find.
for d in 1 2 3 4 5 6 7; do
  w ~/logs/app-2026-12-0$d.log <<X
2026-12-0${d}T06:00:00Z INFO  daily report created
2026-12-0${d}T09:1${d}:22Z WARN  slow response: 1${d}40 ms
2026-12-0${d}T17:4${d}:05Z INFO  backup finished
X
done
w ~/logs/deploy-history.txt <<'X'
2026-12-01 3.3.9
2026-12-06 3.4.0
X
