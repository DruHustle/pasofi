// Helpers of all trials: what a phone, the router and the database say, and what a customer or an agent does by taps. Uses the lab's own tools only.
import { execFileSync } from 'node:child_process'; import { mkdirSync } from 'node:fs'; import { dirname, join } from 'node:path'; import { fileURLToPath } from 'node:url';
import { project, results, sites, state } from '../tools/config.mjs';
import { cli, closeAll, phone, sleep, voucher, urls } from '../lib/phone.mjs';
export { cli, closeAll, phone, sleep, voucher, urls };
export const here = dirname(fileURLToPath(import.meta.url));
// What the steps of one trial tell each other (who is on hold on purpose, which connections are older), and the pictures.
export const notes = join(state, 'notes'), pictures = join(process.env.LAB_RESULTS ?? results, 'pictures'); for (const d of [notes, pictures]) mkdirSync(d, { recursive: true });
const t0 = Date.now(); export const secs = (since = t0) => ((Date.now() - since) / 1000).toFixed(1);
export const say = (...a) => { const l = `${new Date().toISOString().slice(11, 19)} ${secs().padStart(6)}s  ${a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ').replace(/\s*\n\s*/g, ' | ')}`; console.log(l); };
export const bad = []; export const check = (ok, what, t = '') => { say(ok ? 'ok   ' : 'WRONG', what, t ? ': ' + (typeof t === 'string' ? t : JSON.stringify(t)).slice(0, 700) : ''); if (!ok) bad.push(what); return ok; };
export const finish = async () => { const code = bad.length ? 1 : 0; setTimeout(() => process.exit(code), 8000).unref(); await Promise.race([closeAll(), sleep(6)]); setTimeout(() => process.exit(code), 300); say(bad.length ? 'NOT PASSED: ' + bad.join('; ') : 'ALL AS EXPECTED'); };
process.on('unhandledRejection', async e => { say('THE TRIAL STOPPED', String(e.stack ?? e).slice(0, 900)); await closeAll().catch(() => {}); process.exit(1); });
process.on('uncaughtException', e => { say('THE TRIAL STOPPED', String(e.stack ?? e).slice(0, 900)); process.exit(1); });
// ---- the router and its phones ----
export const C = s => `${project}-${s}-1`;
export const r = (...a) => { try { return execFileSync('docker', ['exec', sites.K0.container, ...a.map(String)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return String(e.stdout || e.stderr || e.message).trim(); } };
export const ph = (n, ...a) => r('sh', '/lab/router/phone.sh', n, ...a);
export const guest = (n, ...a) => r('python3', '/lab/router/guest.py', n, ...a);
export const mac = n => '02:00:00:00:01:' + n.toString(16).padStart(2, '0').toUpperCase();
export const who = n => { const l = cli('who').split('\n'); return n === undefined ? l : l.find(x => x.startsWith(mac(n))) ?? 'not signed in'; };
export const paid = n => / https | mac /.test(who(n));
export const kick = n => cli('ros', `/ip hotspot active remove [find where mac-address="${mac(n)}"]`);
export const words = (n, q) => { const o = ph(n, 'login', `${q}-${mac(n)}`, ''); return /data-error="([^"]*)"/.exec(o)?.[1] ?? (/Connected/.test(o) || /onesa.eu\/status/.test(o) ? 'IN' : o.slice(0, 120)); };
export const until = async (f, max = 30) => { const s = Date.now(); while (Date.now() - s < max * 1000) { const v = await f(); if (v) return { v, t: Number(secs(s)) }; await sleep(0.4); } return null; };
export const online204 = n => r('ip', 'netns', 'exec', `p${n}`, 'curl', '-s', '-m', '4', '-o', '/dev/null', '-w', '%{http_code}', 'http://connectivitycheck.gstatic.com/generate_204') === '204';
// Waits until the phone is online, asking twice a second; seconds or null
export const untilOnline = async (n, max = 60) => { const s = Date.now(); while (Date.now() - s < max * 1000) { if (online204(n)) return Number(secs(s)); await sleep(0.5); } return null; };
// Only PasoFi's server is unreachable (RADIUS, router control, ping, website); the rest of the internet works.
export const server = how => r('sh', '-c', how === 'down' ? `tc qdisc del dev wan ingress 2>/dev/null; tc qdisc add dev wan handle ffff: ingress; F="tc filter add dev wan parent ffff: protocol ip"; $F prio 1 u32 match ip protocol 6 0xff match ip sport 80 0xffff match ip src 10.99.0.2/32 action ok; $F prio 2 u32 match ip protocol 17 0xff match ip dport 53 0xffff action ok; $F prio 2 u32 match ip protocol 17 0xff match ip sport 68 0xffff action ok; $F prio 3 u32 match ip dst 10.99.0.1/32 action drop; $F prio 4 u32 match ip dst $GATEWAY/32 action drop; echo "PasoFi cannot be reached"` : `tc qdisc del dev wan ingress; echo "PasoFi can be reached again"`);
// ---- the database ----
export const rows = (db, q) => { const o = cli('sql', db, `SELECT 'JSON' || coalesce(jsonb_agg(t),'[]')::text AS j FROM (${q}) t`); return JSON.parse(o.split('\n').find(l => l.trim().startsWith('JSON')).trim().slice(4)); };
export const exec = (db, q) => cli('sql', db, q);
export const customerOf = n => { const t = r('cat', `/run/guest-p${n}.json`); try { return JSON.parse(t).customer; } catch { return null; } };
export const places = c => rows('prepaid', `SELECT left(g.id::text,4) AS g,state,shared,phone_key IS NOT NULL AS pk,window_key IS NOT NULL AS wk,charged_bytes::bigint AS charged,(upload_high+download_high)::bigint AS seen,stop_received_at IS NOT NULL AS stop,accounting_anomaly AS anomaly,customer_ended_at IS NOT NULL AS ended,taken_over_at IS NOT NULL AS taken FROM access_grants g WHERE customer_id='${c}' AND state<>'closed' ORDER BY issued_at`);
export const totals = () => JSON.stringify(rows('prepaid', `SELECT (SELECT count(*) FROM agent_sales) sales,(SELECT coalesce(sum(price_minor),0)::bigint FROM agent_sales) cents,(SELECT count(*) FROM issued_vouchers WHERE state='redeemed') redeemed,(SELECT count(*) FROM issued_vouchers WHERE state='valid') open_vouchers,(SELECT count(*) FROM purchase_entitlements) bundles,(SELECT count(*) FROM access_grants) connections,(SELECT count(*) FROM access_grants WHERE state<>'closed') open,(SELECT coalesce(sum(consumed_bytes),0)::bigint FROM purchase_entitlements) used`)[0]);
// The packets: last counters of every connection as the router sent them.
export function packets() {
  const text = execFileSync('sh', ['-c', `for c in ${sites.K0.container} ${sites.G0.container}; do docker exec $c cat /run/radius.log 2>/dev/null; done; true`], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const m = new Map(); for (const l of text.split('\n')) { let p; try { p = JSON.parse(l); } catch { continue; } if (p.k !== 'account' || !p.class) continue; const id = p.class.split(':')[1]; if (!id) continue;
    const x = m.get(id) ?? { in: 0, out: 0, stop: false, stops: [] }; const i = (p.in ?? 0) + (p.inG ?? 0) * 2 ** 32, o = (p.out ?? 0) + (p.outG ?? 0) * 2 ** 32; if (p.status !== 1) { x.in = Math.max(x.in, i); x.out = Math.max(x.out, o); } if (p.status === 2) { x.stop = true; x.stops.push(p.t * 1000); } m.set(id, x); }
  return m;
}
// ---- pages ----
export const L = 'https://login.pasofi.mobile.onesa.eu';
export const shot = async (w, name) => { await w.page.screenshot({ path: join(pictures, `${name}.png`) }).catch(e => say('no picture', e.message.split('\n')[0])); };
export const brief = t => `${t.url.replace('https://', '')} :: ${t.text.replace(/\s*\n\s*/g, ' | ').slice(0, 500)}`;
// Like a thumb: taps what the customer sees and counts.
export const tapper = w => { const t = { n: 0, log: [], async tap(name, role) { const all = role ? [w.page.getByRole(role, { name })] : [w.page.getByRole('button', { name }), w.page.getByRole('link', { name })]; let hit; for (let i = 0; i < 60 && !hit; i++) { for (const l of all) for (const e of await l.all()) if (!hit && await e.isVisible().catch(() => false) && await e.isEnabled().catch(() => false)) hit = e; if (!hit) await sleep(0.25); } if (!hit) throw Error(`no button ${name} on ${brief(await w.text())}`); const label = (await hit.innerText()).trim(); await hit.click(); t.n++; t.log.push(label.replace(/\s+/g, ' ').slice(0, 40)); return label; },
  async type(loc, text) { const e = w.page.locator(loc).first(); await e.waitFor(); await e.fill(text); t.log.push('(typed)'); } }; return t; };
// An agent types the cash code of a customer and confirms the sale.
export const agentSells = async (g, code, log = () => {}) => { const ga = tapper(g); for (const i of await g.page.locator('input').all()) if (await i.isVisible()) { await i.fill(code); break; } await ga.tap(/^Check code$/, 'button'); await sleep(1.5); log('agent sees', (await g.text()).text.slice(110, 600));
  for (const s of await g.page.locator('select').all()) if (await s.isVisible() && /Choose where you are/.test(await s.innerText())) { await s.selectOption({ label: sites.K0.name }).catch(async () => { await s.selectOption({ index: 1 }); }); await sleep(1.5); log('agent sees', (await g.text()).text.slice(110, 800)); }
  await g.page.locator('input[type=checkbox]:visible').first().check(); await ga.tap(/^Confirm cash and issue voucher$/, 'button'); await sleep(2); log('agent sees', (await g.text()).text.slice(110, 500)); return ga; };
// Records every change of what the customer sees on a router page, to about 50 ms, with the time. Gives back the list.
export const watch = async (w, label, zero) => { const seen = []; let last = ''; const z = () => zero?.() ?? t0;
  await w.page.exposeFunction('pfSeen', (at, s) => { if (s === last) return; last = s; const sec = ((at - z()) / 1000).toFixed(1); seen.push([Number(sec), s]); say(`[${label}]`, `${sec} s`, s); }).catch(() => {});
  await w.page.addInitScript(() => { const f = () => { const m = document.querySelector('main'); if (!document.body || m && getComputedStyle(m).visibility === 'hidden') return; /* the router's page is hidden until its script has decided */ const v = e => e && !e.hidden ? e.textContent.trim().replace(/\s+/g, ' ') : '', d = document.querySelector('#expiry'), pop = document.querySelector('#pop'), one = document.querySelector('#one');
    window.pfSeen?.(Date.now(), location.host.split('.')[0] + location.pathname + location.hash.slice(0, 30) + ' :: ' + v(document.querySelector('h1')).slice(0, 60) + ' | ' + v(document.querySelector('.hero p, #connection-message')).replace(/\d+:\d\d/, 'M:SS').slice(0, 90) + (one && document.querySelector('main').className === 'one' ? ' | [' + [...one.children].map(x => x.textContent).join(' / ') + ']' : '') + (d && d.open ? ' | [DIALOG] ' + v(document.querySelector('#expiry-text')) : '') + (pop ? ' | [POP] ' + v(pop.querySelector('h2')) : '')); }; setInterval(f, 50); });
  return seen; };
