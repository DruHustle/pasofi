// Stand-in for Vercel: serves the built main website with the headers and rewrites of its
// vercel.json, and runs PasoFi's own relay (api/gateway.mjs) for /api/. TLS with the lab's authority.
import https from 'node:https'; import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs'; import { join, normalize, extname } from 'node:path';
process.env.PAMOFI_VERCEL_PROXY_TOKEN = readFileSync('/run/secrets/vercel_proxy_token', 'utf8').trim();
const handler = (await import('/web/api/gateway.mjs')).default, rules = JSON.parse(readFileSync('/web/vercel.json', 'utf8')), site = '/site';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon' };
const matches = (source, path) => new RegExp('^' + source.replaceAll('.', '\\.').replace('(\\.*)', '(.*)').replace(/\/:path\*/, '(?:/(.*))?') + '$').exec(path);
function serve(req, res) {
  const url = new URL(req.url, 'https://x'), path = url.pathname;
  const address = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  delete req.headers['x-vercel-forwarded-for'];
  if (path.startsWith('/api/')) {
    req.headers['x-vercel-forwarded-for'] = address;
    req.rawHeaders.push('x-vercel-forwarded-for', address);
    url.searchParams.set('__pamofi_path', path.slice(5)); req.url = '/api/gateway' + url.search; return void handler(req, res);
  }
  for (const r of rules.headers) if (matches(r.source, path)) for (const h of r.headers) res.setHeader(h.key, h.value);
  let file = join(site, normalize(decodeURIComponent(path)));
  if (!file.startsWith(site)) file = site;
  if (!existsSync(file) || statSync(file).isDirectory()) { const to = path === '/' ? '/index.html' : rules.rewrites.find(r => r.source === path)?.destination; file = to ? join(site, to) : null; }
  if (!file) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('NOT_FOUND'); }
  res.setHeader('content-type', types[extname(file)] ?? 'application/octet-stream');
  if (!res.hasHeader('cache-control')) res.setHeader('cache-control', 'public, max-age=0, must-revalidate');
  res.end(readFileSync(file));
}
https.createServer({ cert: readFileSync('/run/secrets/public_tls_cert'), key: readFileSync('/run/secrets/public_tls_key') }, serve).listen(443);
http.createServer((q, r) => { r.writeHead(308, { location: 'https://' + q.headers.host + q.url }); r.end(); }).listen(80);
console.log('website ready');
