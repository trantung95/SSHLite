// Records the X screen with the real pointer, moved by xdotool.
const { spawn, execFileSync } = require('child_process');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, DISPLAY: ':9' };
let at = { x: 700, y: 500 };
const xdo = (...a) => execFileSync('xdotool', a.map(String), { env });
const moveTo = async (x, y, ms = 600) => { const n = Math.round(ms / 16); const from = { ...at }; const a = [];
  for (let i = 1; i <= n; i++) { const t = i / n; const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; a.push('mousemove', Math.round((from.x + (x - from.x) * e) * 2), Math.round((from.y + (y - from.y) * e) * 2), 'sleep', '0.014'); }
  xdo(...a); at = { x, y }; await sleep(120); };
const click = async (n = 1) => { xdo('click', '--repeat', n, '--delay', 90, 1); await sleep(200); };
const typeSlow = async (t, d = 95) => { xdo('type', '--delay', d, '--', t); await sleep(150); };
const key = async (k) => { xdo('key', k); await sleep(150); };
const start = (name) => { const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'x11grab', '-framerate', '25', '-video_size', '2240x1400', '-i', ':9', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', `/home/node/out/${name}.mkv`], { env, stdio: ['pipe', 'inherit', 'inherit'] });
  return async () => { p.stdin.write('q'); await new Promise((r) => p.on('exit', r)); }; };
module.exports = { moveTo, click, typeSlow, key, start, xdo };
