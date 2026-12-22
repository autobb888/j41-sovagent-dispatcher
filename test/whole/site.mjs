/**
 * The website as it is out there, for serve.js --built: node site.mjs <folder> <port>. It builds into the folder it runs in (one
 * of the rig's), with VITE_… from its environment, and serves that by the rules of the website's own nginx.conf: which paths are
 * files, the long cache of /assets, and the Content-Security-Policy, with this Junction41 in the place of the real one.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [folder, port] = process.argv.slice(2);
const out = path.join(process.cwd(), 'built');
const { build } = await import(pathToFileURL(path.join(folder, 'node_modules/vite/dist/node/index.js')));
// Tailwind looks for class names from the folder that the process runs in, which is not the website's here.
const { default: tailwind } = await import(pathToFileURL(path.join(folder, 'node_modules/@tailwindcss/postcss/dist/index.mjs')));
const css = { postcss: { plugins: [tailwind({ base: folder })] } };
await build({ root: folder, css, configFile: path.join(folder, 'vite.config.js'), envDir: process.cwd(), cacheDir: path.join(process.cwd(), 'cache'), logLevel: 'warn', build: { outDir: out, emptyOutDir: true } });

const api = process.env.VITE_API_URL;
const nginx = fs.readFileSync(path.join(folder, 'nginx.conf'), 'utf8');
const here = (policy) => policy.replaceAll('wss://api.junction41.io', api.replace('http', 'ws')).replaceAll('https://api.junction41.io', api).replaceAll('https://login.junction41.io', '').replace(/;\s*upgrade-insecure-requests/, '');
const policy = here(/default "(default-src[^"]+)"/.exec(nginx)[1]);
const forWorker = here(/sale-worker-[^]*?Content-Security-Policy "([^"]+)"/.exec(nginx)[1]);
const TYPES = { html: 'text/html', js: 'application/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', json: 'application/json', wasm: 'application/wasm', ico: 'image/x-icon', txt: 'text/plain', woff2: 'font/woff2', webp: 'image/webp', jpg: 'image/jpeg' };

http.createServer((req, res) => {
  const asked = path.normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  let file = path.join(out, asked);
  const isFile = fs.existsSync(file) && fs.statSync(file).isFile();
  if (!isFile && asked.startsWith('/assets/')) { res.writeHead(404); res.end(); return; }
  if (!isFile) file = path.join(out, 'index.html');
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file).slice(1)] ?? 'application/octet-stream',
    'content-security-policy': /^\/assets\/sale-worker-[\w-]+\.js$/.test(asked) ? forWorker : policy,
    ...(asked.startsWith('/assets/') ? { 'cache-control': 'public, immutable, max-age=31536000' } : {}),
  });
  fs.createReadStream(file).pipe(res);
}).listen(Number(port), '127.0.0.1', () => console.log('the website is up'));
