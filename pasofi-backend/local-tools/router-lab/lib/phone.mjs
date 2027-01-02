// Phones with a real browser behind the virtual router.
//   import { phone, voucher, closeAll } from './lib/phone.mjs'
//   const p = await phone(7, { fresh: true });            // joins like a new phone; SITE=G0 for the second router
//   const w = await p.window('androidSignIn');            // a window with its own cookies; see agents below
//   await w.join();                                        // what the phone opens by itself after joining
//   await w.redeem(voucher('lab-day')); console.log(await w.text());
//   await p.off(); await p.on(); await p.online(30); await p.disappear(); await closeAll();
// The pages come through the router: the browser talks to a small proxy in this program, and the
// proxy opens every connection from inside the phone. Nothing else in the lab is reachable from this machine.
import { execFileSync, spawn } from 'node:child_process'; import { createRequire } from 'node:module'; import http from 'node:http'; import net from 'node:net'; import { join } from 'node:path';
import { lab, names, sites } from '../tools/config.mjs';
const { chromium, webkit } = createRequire(join(lab, 'src/now/pasofi-frontend/web/package.json'))('@playwright/test');
export const urls = { login: `https://${names.login}/login`, status: `https://${names.login}/status`, app: `https://${names.hotspot}/connect`, main: `https://${names.site}/` };
export const agents = {
  androidSignIn: 'Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250205.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.52 Mobile Safari/537.36',
  androidChrome: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  iphoneSignIn: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Mobile/15E148 Safari/604.1' };
export const sleep = s => new Promise(r => setTimeout(r, s * 1000));
export const cli = (...a) => execFileSync(process.execPath, [join(lab, 'lab.mjs'), ...a.map(String)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const voucher = (bundle = 'lab-day') => cli('voucher', bundle).split('\n').pop();
// One `docker exec` carries every connection of one phone.
function tunnel(container, n) {
  const child = spawn('docker', ['exec', '-i', container, 'ip', 'netns', 'exec', `p${n}`, 'python3', '/lab/router/mux.py'], { stdio: ['pipe', 'pipe', 'pipe'] }), streams = new Map(); let id = 0, rest = Buffer.alloc(0);
  child.stdin.on('error', () => {}); const failures = []; child.stderr.on('data', d => failures.push(String(d).trim()));
  const send = (i, kind, data = Buffer.alloc(0)) => { const h = Buffer.alloc(9); h.writeUInt32BE(i, 0); h.write(kind, 4); h.writeUInt32BE(data.length, 5); if (child.stdin.writable) child.stdin.write(Buffer.concat([h, data])); };
  child.stdout.on('data', d => { rest = Buffer.concat([rest, d]); while (rest.length >= 9) { const size = rest.readUInt32BE(5); if (rest.length < 9 + size) break; const i = rest.readUInt32BE(0), kind = String.fromCharCode(rest[4]), body = rest.subarray(9, 9 + size); rest = rest.subarray(9 + size); streams.get(i)?.(kind, body); } });
  child.on('exit', () => { for (const s of [...streams.values()]) s('C'); });
  return { failures, stop: () => child.kill(), drop: () => { for (const [i, s] of [...streams]) { send(i, 'C'); s('C'); } },
    open(host, port, socket, { onOpen, first } = {}) {
      const i = ++id, end = () => { streams.delete(i); socket.destroy(); };
      streams.set(i, (kind, body) => { if (kind === 'O') onOpen?.(); else if (kind === 'D') socket.write(body); else end(); });
      send(i, 'O', Buffer.from(`${host} ${port}`)); if (first) send(i, 'D', first);
      socket.on('data', d => send(i, 'D', d)); socket.on('end', () => send(i, 'E')); socket.on('close', () => { if (streams.delete(i)) send(i, 'C'); }); socket.on('error', () => {});
    } };
}
async function proxy(container, n) {
  const t = tunnel(container, n), server = http.createServer(), requests = [];
  server.on('connect', (q, socket, head) => { const [host, port] = q.url.split(':'); requests.push(host); t.open(host, port, socket, { onOpen: () => socket.write('HTTP/1.1 200 OK\r\n\r\n'), first: head.length ? head : undefined }); });
  server.on('request', (q, r) => { // plain http, as used by the check whether a phone is online
    const u = new URL(q.url); requests.push(u.href); const socket = q.socket, lines = [`${q.method} ${u.pathname}${u.search} HTTP/1.1`]; for (let i = 0; i < q.rawHeaders.length; i += 2) if (!/^(proxy-)?connection$/i.test(q.rawHeaders[i])) lines.push(`${q.rawHeaders[i]}: ${q.rawHeaders[i + 1]}`);
    r.detachSocket?.(socket); socket.removeAllListeners('data'); t.open(u.hostname, u.port || 80, socket, { first: Buffer.from(lines.join('\r\n') + '\r\nConnection: close\r\n\r\n') }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); return { ...t, requests, server, url: `http://127.0.0.1:${server.address().port}`, close: () => { t.stop(); server.close(); server.closeAllConnections(); } };
}
const browsers = {}, open = [];
const browser = async apple => browsers[apple] ??= await (apple ? webkit.launch() : chromium.launch({ args: ['--proxy-bypass-list=<-loopback>'] }));
export async function closeAll() { for (const p of open.splice(0)) p.proxy.close(); for (const b of Object.values(browsers)) await b.close(); for (const k in browsers) delete browsers[k]; }
export async function read(page) {
  const text = await page.evaluate(() => [...[...document.querySelectorAll('dialog[open],[role=dialog]')].map(x => '[POP-UP] ' + x.innerText), document.querySelector('main')?.innerText ?? document.body.innerText].join('\n')).catch(e => `(${e.message.split('\n')[0]})`);
  return { url: page.url(), text: text.replace(/\n\s*\n+/g, '\n').trim() };
}
export async function phone(n, { fresh = false, site = process.env.SITE ?? 'K0' } = {}) {
  const container = sites[site].container, run = (...a) => execFileSync('docker', ['exec', container, ...a.map(String)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const radio = (...a) => { try { return run('sh', '/lab/router/phone.sh', n, ...a); } catch (e) { return String(e.stdout ?? e.message).trim(); } };
  const said = fresh ? radio('new') : ''; const via = await proxy(container, n), windows = new Set(); await via.ready;
  const me = { n, said, proxy: via, radio,
    async off() { const t = radio('off'); via.drop(); for (const w of windows) await w.context.setOffline(true); return t; },
    async on() { const t = radio('on'); for (const w of windows) await w.context.setOffline(false); return t; },
    online: (seconds = 30) => radio('online', seconds), probe: () => radio('probe'), load: bytes => radio('load', bytes),
    async disappear() { for (const w of windows) await w.close(); via.close(); return radio('leave'); },
    async window(agent = 'androidSignIn', { start } = {}) {
      const apple = agent.startsWith('iphone'), context = await (await browser(apple)).newContext({ userAgent: agents[agent] ?? agent, proxy: { server: via.url }, ignoreHTTPSErrors: true, viewport: { width: Number(process.env.W ?? 390), height: Number(process.env.HGT ?? 760) }, deviceScaleFactor: 1, hasTouch: true, isMobile: !apple });
      const page = await context.newPage(); page.setDefaultTimeout(20000); const w = { context, page, text: () => read(page), errors: [],
        close: async () => { windows.delete(w); await context.close().catch(() => {}); },
        join: async () => { await page.goto(apple ? 'http://captive.apple.com/hotspot-detect.html' : 'http://connectivitycheck.gstatic.com/generate_204').catch(e => w.errors.push(e.message.split('\n')[0])); return read(page); },
        until: async (pattern, seconds = 30) => { const start = Date.now(); let t; do { t = await read(page); if (pattern.test(t.url + '\n' + t.text)) return { ...t, seconds: (Date.now() - start) / 1000 }; await sleep(0.3); } while (Date.now() - start < seconds * 1000); throw Error(`not seen after ${seconds} s: ${pattern}; the page says: ${t.url} ${t.text.slice(0, 600)}`); },
        redeem: async code => { const input = page.locator('#customer-voucher-code'), type = page.getByRole('button', { name: /type (the|your) (voucher )?code|enter (the|your) code/i });
          if (!await input.isVisible().catch(() => false)) { const link = page.getByRole('link', { name: 'Redeem a voucher' }).first(); if (await link.isVisible().catch(() => false)) await link.click(); else await page.goto(urls.app + '#voucher'); }
          await input.or(type).first().waitFor(); if (!await input.isVisible()) await type.first().click(); await input.fill(code); await page.getByRole('button', { name: 'Redeem voucher' }).click(); } };
      // A member: made-up address and password, a new account unless "known". The phone must be online or at the PasoFi Wi-Fi page.
      w.member = async (email, { password = 'Made-up lab 2027', known = false } = {}) => { await page.goto(urls.app + '#account'); await page.getByRole('main').getByRole('button', { name: 'Sign up or sign in', exact: true }).click(); await page.waitForURL(/auth\.onesa\.eu/);
        if (!known) await page.getByRole('link', { name: /sign up/i }).first().click().catch(() => {}); await page.getByLabel('Email address').fill(email); await page.getByLabel('Password').fill(password); await page.getByRole('button', { name: 'Continue', exact: true }).click(); await page.waitForURL(/pasofi\.mobile/); return w.text(); };
      // The made-up agent or administrator, on the main website or (hotspot: true) the Wi-Fi page.
      w.staff = async (who = 'agent', { hotspot = false } = {}) => { await page.goto(hotspot ? urls.app + '#staff' : urls.main + 'staff'); await page.getByRole('main').getByRole('button', { name: /^Sign in/ }).first()
          .click(); const main = page.getByRole('button', { name: who === 'admin' ? 'PasoFi administrator' : 'PasoFi agent', exact: true }), again = page.getByRole('main').getByRole('button', { name: /^Sign in/ });
        if (hotspot) { await page.waitForURL(/\/admin/); await again.first().click(); } await page.waitForURL(/auth\.onesa\.eu/); await main.click(); await page.waitForURL(/pasofi\.mobile/); return w.text(); };
      page.on('pageerror', e => w.errors.push(e.message)); windows.add(w); if (start) await page.goto(start); return w;
    } };
  open.push(me); return me;
}
