// One part of PasoFi alone is away, and what the phones' pages say meanwhile: node part-away.mjs FIRSTPHONE prepaid-access|radius-api|radius|identity
// Phones with a running bundle: one with free minutes, one without, Android and iPhone; and one customer without a bundle and without free minutes.
import { execFileSync } from 'node:child_process'; import { say, check, who, sleep, finish, phone, shot, cli, watch, voucher, guest, kick, L, brief, ph, C as box } from './helpers.mjs';
import { fullBooks } from './books.mjs';
const first = Number(process.argv[2]), what = process.argv[3], d = (...a) => execFileSync('docker', a, { encoding: 'utf8' }).trim(), C = box(what);
const kinds = [['androidSignIn', 'used', 'R'], ['iphoneSignIn', 'used', 'R'], ['androidSignIn', 'free', 'R'], ['iphoneSignIn', 'free', 'R'], ['androidSignIn', 'used', 'N']], P = []; let t0 = Date.now();
try { cli('freetime', 10); for (const [i, [a, m, k]] of kinds.entries()) { const n = first + i, p = await phone(n, { fresh: true }); if (m === 'used') { ph(n, 'probe'); ph(n, 'trial'); } P.push({ n, p, a, m, k, name: `${n} ${a} free minutes ${m} ${k === 'R' ? 'running bundle' : 'no bundle'}` }); } await sleep(13); cli('freetime', 600);
  for (const x of P) if (x.k === 'R') for (let t = 0; t < 3 && !/ https /.test(who(x.n)); t++) guest(x.n, 'join', voucher('lab-day'));
  for (const x of P) { x.w = await x.p.window(x.a); x.seen = await watch(x.w, x.name, () => t0); await x.p.off(); if (x.k === 'R') kick(x.n); } await sleep(5);
  d('stop', '-t', '2', C); t0 = Date.now(); say(what, 'is away');
  await Promise.all(P.map(async x => { await x.p.on(); for (let i = 0; i < 3; i++) { const e = await x.w.page.goto(L + '/login', { timeout: 60000 }).then(() => '', e => e.message); if (!e) break; say(x.name, "could not open the page yet:", e.split("\n")[0].slice(0, 120)); await sleep(1); } })); await sleep(25);
  for (const x of P) { const t = brief(await x.w.text()).slice(0, 260); await shot(x.w, `part-${what}-away-${x.n}`); say(x.name, 'while it is away:', who(x.n).slice(18, 60), t); }
  d('start', C); const back = Date.now(); say(what, 'is back'); for (const x of P) x.on = null; while (Date.now() - back < 100000 && P.some(x => x.k === 'R' && x.m === 'used' && !x.on)) { for (const x of P) if (!x.on && / https | mac /.test(who(x.n))) x.on = ((Date.now() - back) / 1000).toFixed(0); await sleep(1.5); } await sleep(10);
  for (const x of P) if (x.k === 'R' && !x.on && / https | mac /.test(who(x.n))) x.on = `at most ${((Date.now() - back) / 1000).toFixed(0)}`;
  for (const x of P) { const t = brief(await x.w.text()).slice(0, 200), wrong = x.seen.filter(s => /Wait for tomorrow|buy a bundle/i.test(s[1])); await shot(x.w, `part-${what}-back-${x.n}`); const list = x.seen.map(s => `${s[0]} ${s[1].split(' :: ')[1].slice(0, 60)}`);
    if (x.k === 'N') check(/Wait for tomorrow/.test(t) || /Not connected yet/.test(t), x.name, { now: t, list }); else check(!wrong.length && (x.on || x.m === 'free' && / trial /.test(who(x.n))), x.name, { online_after: x.on, router: who(x.n).slice(18, 60), now: t, list }); }
} finally { try { d('start', C); } catch {} cli('freetime', 600); }
await sleep(8); await fullBooks(what + ' away'); await finish();
