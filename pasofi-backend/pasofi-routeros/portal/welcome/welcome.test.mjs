import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildCopy, buildInstall, buildPages, buildRelease, routerString } from './build-install.mjs';
const read = name => readFile(new URL(name, import.meta.url), 'utf8');
const statusScript = await read('status.js');
// What a phone gets: build-install.mjs leaves out the lines with a comment.
const served = script => script.replace(/^\/\/.*\n/gm, '');
const dialogOf = page => /<dialog[^>]*>([\s\S]*?)<\/dialog>/.exec(page)[1];
function render(source, vars, response = {}) {
  source = source.replace(/^\$\(if http-(status|header) == (\d{3}|"[^"]+")\)([^\n]*)\$\(endif\)\n/gm,
    (_, kind, target, value) => {
      if (kind === 'status') response.status = Number(target);
      else (response.headers ??= {})[JSON.parse(target)] = value;
      return '';
    });
  const stack = []; let active = true;
  return source.split(/(\$\([^)]*\))/g).map(part => {
    if (!part.startsWith('$(')) return active ? part : '';
    const token = part.slice(2, -1);
    if (token.startsWith('if ')) {
      const [, key, operator, quoted, literal] = /^if ([\w-]+)(?: (==|!=) (?:'([^']*)'|(\d+)))?$/.exec(token) ?? [];
      if (!key) throw Error(`Unsupported conditional ${token}`);
      const value = vars[key] ?? '';
      const expected = quoted ?? literal;
      const pass = operator === '==' ? value === expected : operator === '!=' ? value !== expected : !!value && value !== '0';
      stack.push({ parent: active, pass }); active = active && pass; return '';
    }
    if (token === 'else') { const last = stack.at(-1); active = last.parent && !last.pass; return ''; }
    if (token === 'endif') { active = stack.pop().parent; return ''; }
    return active ? (vars[token] ?? '') : '';
  }).join('');
}
test('the legacy captive fallback keeps voucher redemption visible on the dedicated portal', async () => {
  const page = await read('../rlogin.html');
  assert.match(page, /href="https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/connect"[^>]*>Continue to PasoFi<\/a>/);
  assert.match(page, /href="https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/connect#voucher"[^>]*>Redeem voucher<\/a>/);
  assert.doesNotMatch(page, /http-equiv="refresh"|<script/);
});
const loginScript = await read('login.js'), placeScript = await read('place.js');
const phoneAddress = 'AA:BB:CC:DD:EE:FF';
const unescaped = text => text.replaceAll('&amp;', '&');
// Runs place.js and login.js on a rendered login.html with just the parts of a browser it uses. `answers`
// are the router's pages for the sign-ins it sends, in turn: a reason, true for connected,
// null for a lost router, 'timeout' for one that answers nothing, false for RouterOS's own page instead of ours. The pages themselves were tried in real browsers, see README.md.
function firstPage(page, { answers = [], paid, notes = new Map(paid ? [['paid', paid]] : []), session = new Map(), storage = true, now = 1e9, hash = '', place = true } = {}) {
  const done = { sent: [], submitted: 0, left: [], waits: [], notes, session };
  const element = (html = '', attributes = {}) => ({
    innerHTML: html, className: '', attributes, added: {},
    get textContent() { return this.innerHTML.replace(/<[^>]*>/g, ''); }, set textContent(text) { this.innerHTML = text; },
    get dataset() { return Object.fromEntries(Object.entries(this.attributes).map(([name, value]) => [name.replace(/^data-/, ''), value])); }, focus() { done.focused = true; },
    appendChild(child) { this.added[''] = child; child.home = this; return child; }, remove() { delete this.home.added['']; },
    get parts() {
      if (this.source !== this.innerHTML) {
        this.source = this.innerHTML;
        this.made = [...this.innerHTML.matchAll(/<(a|button)([^>]*)>([^<]*)<\/\1>/g)].map(([, tag, attributes, text]) => ({ tag, text, textContent: text, href: unescaped(/href="([^"]*)"/.exec(attributes)?.[1] ?? '') }));
      }
      return this.made;
    },
    get firstChild() { return this.parts[0]; }, get lastChild() { return this.parts.at(-1); }, querySelectorAll() { return this.parts.filter(part => part.tag === 'button'); },
  });
  const inside = pattern => { const found = pattern.exec(page); return found && element(found[1]); };
  const main = element('', Object.fromEntries([.../<main([^>]*)>/.exec(page)[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value])));
  const body = element(), card = element(), note = /<p class="note"/.test(page) ? { style: {} } : null, known = { main, '.note': note, h1: inside(/<h1>([\s\S]*?)<\/h1>/), '.hero p': inside(/<section class="hero">[\s\S]*?<p>([\s\S]*?)<\/p>/), '.card': card,
    '#welcome': /<form id="welcome"/.test(page) ? { submit: () => done.submitted++ } : null, '#bundle': { href: unescaped(/<a id="bundle"[^>]* href="([^"]+)"/.exec(page)[1]) }, 'footer a': { href: 'tel:+263715092221' }, '#up': element() };
  const listeners = {}, root = element();
  const store = map => storage ? new Proxy({}, { get: (_, key) => key === 'removeItem' ? name => map.delete(name) : map.get(key), set: (_, key, value) => map.set(key, String(value)) && true, deleteProperty: (_, key) => map.delete(key) || true }) : undefined;
  const browser = {
    document: { documentElement: root, body, createElement: () => element(), addEventListener: (event, callback) => { listeners[event] = callback; },
      querySelector: selector => selector === '#one' ? card.added[''] ?? null : selector === '#pop' ? body.added[''] ?? null : known[selector] },
    ...(storage ? { localStorage: store(notes), sessionStorage: store(session) } : {}),
    location: { hash, replace: url => done.left.push(url) }, Date: { now: () => now }, setTimeout: (callback, wait, value) => { const timer = { wait, run() { if (!this.over) { this.over = true; callback(value); } } }; done.waits.push(timer); return timer; }, clearTimeout: timer => { if (timer) timer.over = true; },
    XMLHttpRequest: class { abort() { this.gone = true; } open(method, url) { assert.deepEqual([method, url], ['POST', '/login']); } setRequestHeader(name, value) { assert.deepEqual([name, value], ['Content-Type', 'application/x-www-form-urlencoded']); }
      send(data) { done.sent.push(data); done.answer = said => { if (this.gone) return; if (said === null) return this.onerror(); if (said === 'timeout') return this.ontimeout(); this.responseText = said === true ? '<title>PasoFi · Connected</title>' : said === false ? '<title>Internet hotspot - Log in</title>' : `<title>PasoFi · Welcome</title><main data-error="${said}">`; this.onload(); }; if (answers.length) done.answer(answers.shift()); } },
  };
  browser.window = browser; vm.createContext(browser);
  for (const script of place ? [placeScript, loginScript] : [loginScript]) vm.runInContext(served(script), browser);
  Object.assign(done, { goes: () => browser.location, hidden: root.className === 'js', main, title: () => known.h1.textContent, text: () => known['.hero p'].textContent, one: () => main.className === 'one' ? card.added[''].parts : null, pop: () => body.added[''], note: () => !!note && note.style.display !== 'none' });
  listeners.DOMContentLoaded();
  assert.equal(root.className, '', 'the page is shown again at once');
  return done;
}
const again = `username=again-${phoneAddress}&password=`, tapped = `username=start-${phoneAddress}&password=`, taken = `username=take-${phoneAddress}&password=`;
// Phones that wait together do not ask together: each waits between six and nine seconds.
const aWhile = wait => wait >= 6000 && wait < 9000;
const firstVisit = async (trial, options, site = {}) => firstPage(render((await buildPages(site))['login.html'], { trial, mac: phoneAddress }), options);
test('the first page asks once whether the phone has a bundle, and free time waits for the answer', async () => {
  const asked = await firstVisit('yes');
  assert.ok(asked.hidden, 'nothing flashes before the script has decided');
  assert.deepEqual(asked.sent, [again]);
  assert.equal(asked.title(), 'Checking for your bundle…'); assert.equal(asked.main.className, 'busy');
  assert.equal(asked.submitted, 0);
  // No bundle known here, or an older server without a reason.
  for (const said of ['PF:none', 'invalid username or password', 'PF:something-new']) {
    const none = await firstVisit('yes', { answers: [said] });
    assert.deepEqual([none.sent.length, none.submitted, none.left, none.waits.length], [1, 1, [], 0], said);
    assert.equal(none.title(), 'Your firstminutes are on us.'); assert.match(none.text(), /getting you online/);
    const used = await firstVisit('no', { answers: [said] });
    assert.deepEqual([used.sent.length, used.submitted, used.left, used.waits.length], [1, 0, [], 0], said);
    assert.equal(used.title(), 'You have used up your free minutes for today.'); assert.equal(used.main.className, '');
  }
  const known = await firstVisit('yes', { answers: [true] });
  assert.deepEqual([known.submitted, known.left], [0, ['/status']]);
  // The router dropped the connection, as it does when it forgets the phone. Nobody has said that there is no bundle.
  for (const trial of ['yes', 'no']) {
    const lost = await firstVisit(trial, { answers: [null] });
    assert.deepEqual([lost.sent.length, lost.submitted, lost.title(), lost.waits[0].wait], [1, 0, 'Checking for your bundle…', 2000]);
    lost.waits[0].run(); lost.answer(true); assert.deepEqual(lost.left, ['/status']);
    const gone = await firstVisit(trial, { answers: Array(9).fill(null) }); for (let tries = 0; tries < 8; tries++) gone.waits[tries].run();
    assert.deepEqual([gone.sent.length, gone.waits.length, gone.submitted, gone.title()], [9, 9, 0, 'Not connected yet.']);
  }
});
test('without an answer from PasoFi free time starts at once, and the note is not followed to its website', async () => {
  // The first words come from the router, the second from FreeRADIUS while PasoFi’s own service is away.
  for (const said of ['RADIUS server is not responding', 'PasoFi is not responding', 'timeout']) for (const paid of [undefined, '1']) {
    // The website is as far away as PasoFi itself, so following the note would end on a page that cannot load.
    const free = await firstVisit('yes', { answers: [said], paid });
    assert.deepEqual([free.sent.length, free.submitted, typeof free.goes(), free.left, free.waits.length], [1, 1, 'object', [], 0], `${said} ${paid}`);
    assert.match(free.text(), /getting you online/);
    // Without free minutes nobody may say "wait for tomorrow or buy": this phone may have a bundle.
    const used = await firstVisit('no', { answers: [said], paid });
    assert.deepEqual([used.submitted, typeof used.goes(), used.left, used.title()], [0, 'object', [], 'Not connected yet.'], `${said} ${paid}`);
    assert.deepEqual(used.one().map(part => part.text), ['Try again', 'Other ways to connect']);
    // The note stays for the next question, which PasoFi may answer.
    assert.equal(used.notes.get('paid'), paid);
    used.one()[0].onclick(); used.answer('PF:none'); assert.deepEqual(used.sent, [again, again]);
    if (paid) { assert.match(used.goes(), /\/connect#wifi\?reconnect=1/); assert.equal(used.notes.size, 0); } else assert.equal(used.title(), 'You have used up your free minutes for today.');
  }
  // The line comes back while the page asks: the same question is answered, and the bundle is there.
  const back = await firstVisit('yes', { paid: '1' }); assert.deepEqual([back.sent, back.submitted, back.waits.length], [[again], 0, 0]);
  back.answer(true); assert.deepEqual([back.left, back.submitted], [['/status'], 0]);
});
test('a used-up bundle gets the pop-up first, and free time does not start by itself', async () => {
  const nasId = '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c';
  for (const trial of ['yes', 'no']) {
    const page = await firstVisit(trial, { answers: ['PF:used-up'], paid: '1' }, { nasId }), pop = page.pop();
    assert.match(pop.innerHTML, /role="dialog" aria-modal="true" aria-labelledby="up"><h2 id="up" tabindex="-1">Your bundle is used up<\/h2><p>Buy another bundle or redeem a voucher to get back online\.<\/p>/);
    assert.deepEqual(pop.parts.map(part => part.text), ['Buy another bundle', 'Redeem voucher', ...(trial === 'yes' ? ['Start my free time'] : []), 'Close']);
    assert.deepEqual(pop.parts.slice(0, 2).map(part => part.href), ['bundles', 'voucher'].map(name => `https://hotspot.pasofi.mobile.onesa.eu/connect#${name}?nas=${nasId}`));
    assert.ok(page.focused);
    assert.deepEqual([page.submitted, page.left, page.waits.length, page.notes.size], [0, [], 0, 0]);
    if (trial === 'yes') { pop.parts.at(-2).onclick(); assert.equal(page.submitted, 1); } else pop.parts.at(-1).onclick();
    assert.equal(page.pop(), undefined);
  }
  const words = await readFile(new URL('../../../../pasofi-frontend/web/src/BundleEnded.tsx', import.meta.url), 'utf8');
  for (const same of ['Your bundle is used up', 'Buy another bundle', 'Redeem voucher', 'Close']) assert.ok(words.includes(same) && placeScript.includes(same), `the same words as the website: ${same}`);
});
test('a waiting bundle is started only by a tap', async () => {
  for (const [said, title, label] of [['PF:next', 'Your next bundle is ready.', 'Start my next bundle'], ['PF:paused', 'Your bundle is waiting.', 'Connect']]) {
    const page = await firstVisit('yes', { answers: [said], paid: '1' });
    assert.equal(page.title(), title);
    assert.deepEqual(page.one().map(part => part.text), [label, 'Other ways to connect']);
    assert.deepEqual([page.sent, page.submitted, page.left, page.waits.length], [[again], 0, [], 0]);
    assert.equal(page.one()[0].onclick(), false);
    assert.deepEqual(page.sent, [again, tapped]);
    page.answer(true); assert.deepEqual(page.left, ['/status']);
    // A tap that does not work says so, and never falls back to free time by itself.
    const failed = await firstVisit('yes', { answers: [said] });
    failed.one()[0].onclick(); failed.answer('PF:none');
    assert.equal(failed.title(), 'Not connected yet.'); assert.equal(failed.submitted, 0);
    failed.one()[0].onclick(); assert.deepEqual(failed.sent, [again, tapped, tapped]);
    failed.answer('PF:used-up'); assert.ok(failed.pop());
  }
  // The rest of the page never says "wait for tomorrow or buy" to somebody whose bundle waits, runs or is not known yet.
  for (const trial of ['yes', 'no']) for (const said of ['PF:next', 'PF:paused', 'PF:review', 'PF:phones=1', 'PF:phones=3', 'PF:code', ...(trial === 'no' ? ['timeout'] : [])]) {
    const other = await firstVisit(trial, { answers: [said] }); assert.equal(other.one()[1].onclick(), false);
    assert.deepEqual([other.main.className, other.title(), other.text(), other.submitted], ['', 'Other ways to connect', '', 0], `${trial} ${said}`);
  }
  const review = await firstVisit('no', { answers: ['PF:review'] });
  assert.equal(review.title(), 'Please call PasoFi.');
  assert.deepEqual([review.one()[0].text, review.one()[0].href, review.one()[0].onclick], ['Call PasoFi', 'tel:+263715092221', undefined]);
});
test('an old connection that is still closing is waited for, eight times at most', async () => {
  const page = await firstVisit('yes', { answers: ['PF:wait'], paid: '1' });
  for (let tries = 1; tries <= 8; tries++) {
    assert.equal(page.title(), 'Reconnecting your bundle.'); assert.equal(page.main.className, 'busy');
    assert.equal(page.waits.length, tries); assert.ok(aWhile(page.waits.at(-1).wait)); assert.equal(page.sent.length, tries);
    page.waits.at(-1).run(); page.answer('PF:wait');
  }
  assert.deepEqual([page.sent.length, page.waits.length, page.submitted, page.left], [9, 9, 0, []]);
  assert.equal(page.title(), 'Not connected yet.'); assert.equal(page.one()[0].text, 'Try again');
  page.one()[0].onclick(); page.answer(true); assert.deepEqual(page.left, ['/status']);
  // The router forgot this phone during the question (known-phones-on.rsc, when the line is back).
  const forgotten = await firstVisit('yes', { answers: [false] });
  assert.equal(forgotten.title(), 'Checking for your bundle…'); assert.equal(forgotten.submitted, 0); assert.equal(forgotten.waits[0].wait, 2000);
  forgotten.waits[0].run(); forgotten.answer(true); assert.deepEqual(forgotten.left, ['/status']);
  const soon = await firstVisit('yes', { answers: ['PF:wait'] }); soon.waits[0].run(); soon.answer('PF:next');
  assert.equal(soon.title(), 'Your next bundle is ready.'); assert.equal(soon.waits.length, 1);
});
// RouterOS answers a second sign-in of a phone at once with this text while the first is still with the server.
const busy = 'already authorizing, retry later';
// And with this one for a second or two after a connection by address has ended.
const justEnded = 'configuration error (IP 10.20.0.179 does not have to log in)';
test('a page loaded twice, or open in two windows, asks again instead of giving up', async () => {
  for (const said of ['PF:used-up', 'PF:none', true]) {
    const page = await firstVisit('yes', { answers: [busy, justEnded] });
    for (let asked = 1; asked <= 2; asked++) {
      assert.equal(page.title(), 'Checking for your bundle…'); assert.equal(page.main.className, 'busy');
      assert.deepEqual([page.sent.length, page.submitted, page.waits.length, page.waits.at(-1).wait], [asked, 0, asked, 2000]);
      page.waits.at(-1).run();
    }
    page.answer(said); assert.deepEqual(page.sent, [again, again, again]);
    assert.deepEqual([!!page.pop(), page.submitted, page.left], [said === 'PF:used-up', said === 'PF:none' ? 1 : 0, said === true ? ['/status'] : []]);
  }
  // An older server gives no reason. That it was asked twice must not look like a bundle that is known.
  const older = await firstVisit('yes', { answers: [busy] }); older.waits[0].run(); older.answer('invalid username or password');
  assert.deepEqual([older.submitted, older.waits.length], [1, 1]);
  const never = await firstVisit('yes', { answers: Array(9).fill(busy) }); for (let tries = 0; tries < 8; tries++) never.waits[tries].run();
  assert.deepEqual([never.sent.length, never.waits.length, never.submitted], [9, 9, 0]); assert.equal(never.title(), 'Not connected yet.');
  // The same words in the page itself: that sign-in was not refused, so the page asks.
  const pages = await buildPages(), refused = (options, trial = 'yes', error = busy) => firstPage(render(pages['flogin.html'], { trial, mac: phoneAddress, error }), options);
  for (const trial of ['yes', 'no']) for (const error of [busy, justEnded]) { const page = refused({ answers: ['PF:paused'] }, trial, error); assert.deepEqual(page.sent, [again]); assert.equal(page.title(), 'Your bundle is waiting.'); }
  assert.equal(refused({ answers: ['PF:none'] }).submitted, 1);
  // A tap that meets a busy router is repeated as a tap.
  const tap = await firstVisit('yes', { answers: ['PF:paused', busy, true] }); tap.one()[0].onclick(); tap.waits[0].run();
  assert.deepEqual([tap.sent, tap.left], [[again, tapped, tapped], ['/status']]);
});
test('while "Not connected yet" stands there the page goes on asking by itself, and only PasoFi’s own word changes it', async () => {
  const silent = ['RADIUS server is not responding', 'PasoFi is not responding', 'timeout', null, false, busy];
  // Nobody answered: without free minutes, after eight times "wait", and after a tap.
  const stuck = { silent: ['no', 'timeout'], waited: ['yes', 'PF:wait', ...Array(8).fill('PF:wait')], tapped: ['yes', 'PF:paused', 'RADIUS server is not responding'] };
  const open = async name => {
    const [trial, ...answers] = stuck[name], page = await firstVisit(trial, { answers, paid: '1' }); if (name === 'tapped') page.one()[0].onclick();
    while (page.main.className === 'busy') page.waits.at(-1).run();
    assert.deepEqual([page.title(), page.waits.at(-1).wait], ['Not connected yet.', 15_000]); page.before = page.sent.length; return page;
  };
  for (const name of Object.keys(stuck)) {
    const page = await open(name), box = page.one()[0];
    for (const [asked, said] of silent.entries()) {
      page.waits.at(-1).run(); assert.deepEqual(page.sent.slice(page.before), Array(asked + 1).fill(again), 'always the question, never a tap');
      assert.equal(page.title(), 'Not connected yet.', 'the page does not flicker while it asks'); page.answer(said);
      assert.deepEqual([page.title(), page.one()[0], page.waits.at(-1).wait, page.submitted], ['Not connected yet.', box, 15_000, 0], `${name} ${said}`);
    }
    // PasoFi is back. The old connection is still closing, then the bundle is there without a tap.
    page.waits.at(-1).run(); page.answer('PF:wait'); assert.deepEqual([page.title(), page.main.className, aWhile(page.waits.at(-1).wait)], ['Reconnecting your bundle.', 'busy', true]);
    page.waits.at(-1).run(); page.answer(true); assert.deepEqual([page.left, page.submitted], [['/status'], 0]);
    // The phone came online without this page: the router answers "Connected" at once.
    const other = await open(name); other.waits.at(-1).run(); other.answer(true); assert.deepEqual(other.left, ['/status']);
  }
  for (const [said, title] of [['PF:paused', 'Your bundle is waiting.'], ['PF:next', 'Your next bundle is ready.'], ['PF:review', 'Please call PasoFi.'], ['PF:used-up', 'You have used up your free minutes for today.'],
    ['PF:phones=1', 'Your bundle is in use on another phone.'], ['PF:phones=3', 'Your bundle is in use on 3 phones.'], ['PF:code', 'Your next bundle is ready.']]) {
    const page = await open('silent'); page.waits.at(-1).run(); page.answer(said); assert.equal(page.title(), title); assert.equal(!!page.pop(), said === 'PF:used-up');
    page.waits.at(-1).run(); assert.equal(page.sent.length, page.before + 1, 'answered, so it asks no more');
  }
  // The customer opens the rest of the page, before or while it asks. Then nothing changes under the customer's hands.
  const before = await open('silent'); before.one()[1].onclick(); before.waits.at(-1).run(); assert.equal(before.sent.length, before.before);
  for (const said of ['PF:wait', 'PF:none', 'PF:used-up', 'PF:phones=3', 'PF:code', 'timeout']) {
    const reads = await open('silent'); reads.waits.at(-1).run(); reads.one()[1].onclick(); reads.answer(said); reads.waits.at(-1).run();
    assert.deepEqual([reads.main.className, !!reads.pop(), typeof reads.goes(), reads.sent.length], ['', false, 'object', reads.before + 1], said);
  }
  // A tap while the quiet question is on its way: the router is busy, and the tap's own question goes on. One chain of questions stays.
  const tap = await open('silent'); tap.waits.at(-1).run(); const quiet = tap.answer; tap.one()[0].onclick(); tap.answer(busy); assert.equal(tap.main.className, 'busy');
  quiet('timeout'); assert.equal(tap.title(), 'Checking for your bundle…'); tap.waits.find(timer => timer.wait === 2000).run(); tap.answer('timeout');
  assert.equal(tap.title(), 'Not connected yet.'); assert.equal(tap.waits.filter(timer => timer.wait === 15_000 && !timer.over).length, 1);
  // A tap that PasoFi answered has its answer. It never falls back to free time by itself.
  const none = await firstVisit('yes', { answers: ['PF:paused', 'PF:none'] }); none.one()[0].onclick(); assert.deepEqual([none.title(), none.waits.length], ['Not connected yet.', 0]);
});
test('once PasoFi said wait, only its own words end the waiting', async () => {
  // A silent moment on a weak line, a refusal without a reason, no answer at all, a router that is busy.
  for (const trial of ['yes', 'no']) for (const [said, wait] of [['RADIUS server is not responding', null], ['invalid username or password', null], ['timeout', null], [null, 2000], [busy, 2000], [false, 2000]]) {
    const page = await firstVisit(trial, { answers: ['PF:wait', said], paid: '1' }); page.waits[0].run();
    assert.equal(page.title(), 'Reconnecting your bundle.'); assert.equal(page.main.className, 'busy');
    assert.deepEqual([page.submitted, page.waits.length, page.left], [0, 2, []], String(said));
    assert.ok(wait ? page.waits[1].wait === wait : aWhile(page.waits[1].wait));
    page.waits[1].run(); page.answer(true); assert.deepEqual(page.left, ['/status']);
    const limit = await firstVisit(trial, { answers: ['PF:wait', ...Array(8).fill(said)] }); for (let tries = 0; tries < 8; tries++) limit.waits[tries].run();
    assert.deepEqual([limit.sent.length, limit.waits.length, limit.submitted], [9, 9, 0]);
    assert.equal(limit.title(), 'Not connected yet.'); assert.equal(limit.one()[0].text, 'Try again');
  }
  const none = await firstVisit('yes', { answers: ['PF:wait', 'PF:none'] }); none.waits[0].run(); assert.equal(none.submitted, 1);
  const ended = await firstVisit('no', { answers: ['PF:wait', 'PF:used-up'] }); ended.waits[0].run(); assert.ok(ended.pop());
});
test('a website sign-in that is refused after the page ended the connection asks once for the phone’s own bundle', async () => {
  const pages = await buildPages(), wish = 'https://hotspot.pasofi.mobile.onesa.eu/connect#usage', refused = { trial: 'no', mac: phoneAddress, error: 'invalid username or password' };
  // alogin.html keeps the page PasoFi asked for only while it ends a running connection for the new sign-in.
  const session = new Map(), vars = { var: 'synthetic-user', 'session-id': 'synthetic-pass', 'login-by': '', 'link-redirect': wish };
  assert.equal(signedIn(render(pages['alogin.html'], vars), { session }).submitted, 1);
  const back = firstPage(render(pages['flogin.html'], refused), { session, answers: [true] });
  assert.deepEqual([back.sent, back.left, back.session.has('to')], [[tapped], ['/status'], false]);
  const ended = firstPage(render(pages['flogin.html'], refused), { session: new Map([['to', wish]]), answers: ['PF:used-up'] }); assert.ok(ended.pop());
  const unknown = firstPage(render(pages['flogin.html'], { ...refused, trial: 'yes' }), { session: new Map([['to', wish]]), answers: ['PF:none'] });
  assert.deepEqual([unknown.sent, unknown.submitted, unknown.waits.length], [[tapped], 0, 0]); assert.equal(unknown.title(), 'Not connected yet.');
  // Without a refusal a wish that was left behind is only forgotten: a tap is never made up.
  const later = await firstVisit('yes', { session: new Map([['to', wish]]) }); assert.deepEqual([later.sent, later.session.has('to')], [[again], false]);
});
test('sent here by PasoFi’s website, the first page leads straight on to the page that connects', async () => {
  const nasId = '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c', own = `https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${nasId}`;
  for (const trial of ['yes', 'no']) for (const session of [new Map(), new Map([['on', '999999000']])]) {
    const page = await firstVisit(trial, { hash: '#connect', session }, { nasId });
    assert.deepEqual([page.left, page.sent, page.submitted, page.waits.length], [[own], [], 0, 0]); assert.equal(page.main.className, 'busy');
  }
  assert.deepEqual((await firstVisit('yes', { hash: '#other' })).sent, [again]);
  const website = await readFile(new URL('../../../../pasofi-frontend/web/src/router-reachability.ts', import.meta.url), 'utf8');
  assert.ok(website.includes("'/status'") && website.includes("'#connect'"), 'the website still sends this mark');
});
test('after a paid connection the first page leads once to PasoFi if the router gets no reason', async () => {
  const portal = 'https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c';
  // Also while free minutes are left: they must not hide that the bundle has ended.
  for (const trial of ['yes', 'no']) for (const said of ['PF:none', 'invalid username or password']) {
    const page = await firstVisit(trial, { answers: [said], paid: '1' }, { nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c' });
    assert.deepEqual([page.submitted, page.notes.size], [0, 0]); assert.equal(page.goes(), portal);
  }
  // A sign-in window without storage behaves as if there were no note.
  assert.equal((await firstVisit('yes', { answers: ['PF:none'], storage: false })).submitted, 1);
});
test('nothing is sent by itself after a refused sign-in, nor right after a connection that did not hold', async () => {
  const pages = await buildPages();
  for (const error of ['failed', 'invalid username or password', 'RADIUS server is not responding']) {
    const page = firstPage(render(pages['flogin.html'], { trial: 'yes', mac: phoneAddress, error }));
    assert.deepEqual([page.sent, page.submitted, page.left, page.waits.length, page.main.className], [[], 0, [], 0, '']);
  }
  const session = new Map();
  assert.equal((await firstVisit('yes', { answers: [true], session, now: 1e9 })).sent.length, 1);
  assert.equal((await firstVisit('yes', { session, now: 1e9 + 14_000 })).sent.length, 0);
  assert.equal((await firstVisit('yes', { session, now: 1e9 + 16_000 })).sent.length, 1);
});
test('a bundle in use on as many phones as it allows: this phone can take a place', async () => {
  for (const [said, title, text] of [
    ['PF:phones=1', 'Your bundle is in use on another phone.', 'Move it here, and the other phone goes offline.'],
    ['PF:phones=3', 'Your bundle is in use on 3 phones.', 'Move it here, and the phone that came online last goes offline.'],
  ]) for (const trial of ['yes', 'no']) {
    const page = await firstVisit(trial, { answers: [said], paid: '1' });
    assert.deepEqual([page.title(), page.text(), page.one().map(part => part.text)], [title, text, ['Move my Wi-Fi to this phone', 'Other ways to connect']]);
    assert.deepEqual([page.sent, page.submitted, page.left, page.waits.length, page.notes.size], [[again], 0, [], 0, 0], 'nothing by itself');
    // The question for the place is never an accepted sign-in. The sign-in follows when the other phone has had time to end.
    assert.equal(page.one()[0].onclick(), false); page.answer('PF:wait');
    assert.deepEqual([page.sent, page.title(), aWhile(page.waits[0].wait)], [[again, taken], 'Reconnecting your bundle.', true]);
    page.waits[0].run(); assert.deepEqual(page.sent, [again, taken, tapped]);
    page.answer('PF:wait'); page.waits[1].run(); page.answer(true);
    assert.deepEqual([page.sent, page.left, page.submitted], [[again, taken, tapped, tapped], ['/status'], 0]);
  }
  const taking = async (...answers) => { const page = await firstVisit('yes', { answers: ['PF:phones=3', ...answers] }); page.one()[0].onclick(); return page; };
  // The router was busy or forgot the phone just then, so nobody has asked for the place yet. Anything else without PasoFi's words goes on as a sign-in.
  for (const said of [busy, null, false]) { const page = await taking(said, 'PF:wait'); assert.equal(page.waits[0].wait, 2000); page.waits[0].run(); assert.deepEqual(page.sent, [again, taken, taken], String(said)); }
  for (const said of ['timeout', 'RADIUS server is not responding', 'PasoFi is not responding', 'invalid username or password']) {
    const page = await taking(said, true); assert.ok(aWhile(page.waits[0].wait), String(said)); page.waits[0].run(); assert.deepEqual([page.sent, page.left], [[again, taken, tapped], ['/status']]);
  }
  // Somebody else was quicker, or the bundle ended meanwhile: the page says so.
  const late = await taking('PF:wait', 'PF:phones=3'); late.waits[0].run(); assert.equal(late.title(), 'Your bundle is in use on 3 phones.');
  const over = await taking('PF:used-up'); assert.ok(over.pop());
  const none = await taking('PF:none'); assert.deepEqual([none.title(), none.submitted], ['Not connected yet.', 0]);
  none.one()[0].onclick(); assert.deepEqual(none.sent, [again, taken, taken]);
  const other = await firstVisit('yes', { answers: ['PF:phones=2'] }); other.one()[1].onclick(); assert.deepEqual([other.title(), other.text(), other.main.className, other.submitted], ['Other ways to connect', '', '', 0]);
  // PasoFi knows a phone that it told the number, so a silent moment does not mean that there is no bundle.
  const silent = await firstVisit('yes', { answers: ['PF:wait', 'PF:phones=2'] }); silent.waits[0].run(); assert.equal(silent.title(), 'Your bundle is in use on 2 phones.');
});
test('a bundle that needs its own code leads to PasoFi’s page', async () => {
  const nasId = '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c', page = await firstVisit('yes', { answers: ['PF:code'] }, { nasId });
  assert.deepEqual([page.title(), page.text()], ['Your next bundle is ready.', 'Sign in, or enter the code of that bundle.']);
  assert.deepEqual(page.one().map(part => part.text), ['Open PasoFi', 'Other ways to connect']);
  assert.deepEqual([page.submitted, page.waits.length], [0, 0]);
  assert.deepEqual([page.one()[0].href, page.one()[0].onclick], [`https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${nasId}`, undefined]);
});
test('a sign-in from PasoFi’s pages that comes back with PasoFi’s words is answered without another question', async () => {
  const pages = await buildPages(), refused = (error, options, trial = 'yes') => firstPage(render(pages['flogin.html'], { trial, mac: phoneAddress, error }), options);
  for (const trial of ['yes', 'no']) {
    const full = refused('PF:phones=2', {}, trial); assert.deepEqual([full.sent, full.title(), full.submitted], [[], 'Your bundle is in use on 2 phones.', 0]);
    full.one()[0].onclick(); full.answer('PF:wait'); full.waits[0].run(); assert.deepEqual(full.sent, [taken, tapped]);
    // The person has just pressed Connect, so the page goes on as a tap.
    const wait = refused('PF:wait', {}, trial); assert.deepEqual([wait.sent, wait.title(), aWhile(wait.waits[0].wait)], [[], 'Reconnecting your bundle.', true]);
    wait.waits[0].run(); assert.deepEqual(wait.sent, [tapped]); wait.answer(true); assert.deepEqual(wait.left, ['/status']);
    assert.ok(refused('PF:used-up', {}, trial).pop());
    // The note "We couldn’t connect you" is for a refusal without a reason. "Other ways to connect" shows the rest of the page without it then.
    for (const [said, note] of [['PF:phones=2', false], ['PF:code', false], ['PF:wait', false], ['PF:used-up', false], ['invalid username or password', true]]) assert.equal(refused(said, {}, trial).note(), note, said);
    const unknown = refused('PF:none', {}, trial); assert.deepEqual([unknown.sent, unknown.submitted, unknown.title()], [[], 0, 'Not connected yet.']);
  }
  // The same when alogin.html ended a running connection for that sign-in.
  const moved = refused('PF:wait', { session: new Map([['to', '/status']]) }); moved.waits[0].run(); assert.deepEqual([moved.sent, moved.session.has('to')], [[tapped], false]);
});
test('a take-over and a dropout meet: nobody is left on a page that has stopped asking', async () => {
  const stuck = async (trial = 'no') => { const page = await firstVisit(trial, { answers: ['PF:wait', ...Array(8).fill('PF:wait')] }); while (page.main.className === 'busy') page.waits.at(-1).run(); assert.equal(page.title(), 'Not connected yet.'); page.sent.length = 0; return page; };
  const ask = page => page.waits.at(-1).run(), quietly = (page, said) => { assert.equal(page.waits.at(-1).wait, 15_000); ask(page); page.answer(said); };
  for (const trial of ['yes', 'no']) {
    // This phone waits quietly after a dropout. Meanwhile others have taken every place, and the page says so without a tap.
    const page = await stuck(trial); quietly(page, 'PF:phones=3'); assert.deepEqual([page.sent, page.title()], [[again], 'Your bundle is in use on 3 phones.']);
    assert.ok(page.waits.every(timer => timer.over), 'the offer stays still');
    // The place becomes free later than the page waits for it: then it goes on asking quietly, without a second take-over.
    page.one()[0].onclick(); page.answer('PF:wait'); for (let tries = 1; tries <= 8; tries++) { assert.equal(page.title(), 'Reconnecting your bundle.'); ask(page); page.answer('PF:wait'); }
    assert.deepEqual([page.title(), page.one()[0].text, page.sent], ['Not connected yet.', 'Try again', [again, taken, ...Array(8).fill(tapped)]]);
    quietly(page, 'timeout'); assert.equal(page.title(), 'Not connected yet.'); quietly(page, true); assert.deepEqual([page.left, page.submitted, page.sent.filter(data => data === taken).length], [['/status'], 0, 1]);
  }
  // PasoFi is away during the take-over. Once it is back the page says what is true then, and the tap asks for the place again.
  const away = await stuck(); quietly(away, 'PF:phones=2'); away.one()[0].onclick();
  for (let tries = 0; tries < 9; tries++) { if (tries) ask(away); away.answer('RADIUS server is not responding'); }
  assert.deepEqual([away.title(), away.sent.length, away.submitted], ['Not connected yet.', 10, 0]); quietly(away, 'PF:phones=2'); assert.equal(away.title(), 'Your bundle is in use on 2 phones.');
  away.one()[0].onclick(); away.answer('PF:wait'); ask(away); away.answer(true); assert.deepEqual([away.sent.slice(-2), away.left], [[taken, tapped], ['/status']]);
  // The same with the sign-in that the website or an app sent to the router: it came back with "wait", and then every place was taken.
  const pages = await buildPages(), back = firstPage(render(pages['flogin.html'], { trial: 'no', mac: phoneAddress, error: 'PF:wait' }));
  for (let tries = 0; tries < 8; tries++) { ask(back); back.answer('timeout'); } assert.equal(back.title(), 'Not connected yet.'); quietly(back, 'PF:phones=5'); assert.equal(back.title(), 'Your bundle is in use on 5 phones.');
  // After a dropout the guest's next bundle needs its own code. The page neither starts the free time nor goes on asking.
  for (const trial of ['yes', 'no']) {
    const late = await firstVisit(trial, { answers: ['PF:wait', 'PF:code'], paid: '1' }); ask(late);
    assert.deepEqual([late.title(), late.one()[0].text, late.submitted, late.waits.length, late.notes.size], ['Your next bundle is ready.', 'Open PasoFi', 0, 1, 0]);
    const quiet = await stuck(trial); quietly(quiet, 'PF:code'); assert.deepEqual([quiet.title(), quiet.submitted, quiet.waits.every(timer => timer.over)], ['Your next bundle is ready.', 0, true]);
  }
});
test('without place.js the first page works as before', async () => {
  for (const [said, title] of [['PF:paused', 'Your bundle is waiting.'], ['PF:wait', 'Reconnecting your bundle.']]) assert.equal((await firstVisit('yes', { answers: [said], place: false })).title(), title);
  assert.equal((await firstVisit('yes', { answers: ['PF:none'], place: false })).submitted, 1);
  assert.deepEqual((await firstVisit('no', { answers: ['PF:phones=3'], place: false })).left, []);
  // The pop-up is missing then, but nothing starts by itself, and the page has all that is in it.
  for (const trial of ['yes', 'no']) { const page = await firstVisit(trial, { answers: ['PF:used-up'], place: false, paid: '1' }); assert.deepEqual([page.pop(), page.submitted, page.main.className, page.left, page.notes.size], [undefined, 0, '', [], 0]); }
});
test('the scripts and styles suit old phones, load nothing from outside and hold no router tokens', async () => {
  for (const source of [loginScript, placeScript, statusScript]) {
    assert.doesNotMatch(source, /\$|https?:|<\/?script/);
    assert.doesNotMatch(source, /\?\.[a-z(\[]|\?\?|\*\*|catch\s*\{|replaceAll|\.at\(|\.flat|matchAll|AbortController|AbortSignal|async |await |globalThis/);
  }
  // Older still: the page every phone sees first needs nothing newer than ES5.
  for (const source of [loginScript, placeScript]) assert.doesNotMatch(source, /=>|`|\b(?:const|let|class|Promise|fetch)\b(?!=)/);
  const css = await read('pasofi.css');
  assert.doesNotMatch(css, /@import|url\(|inset:|:is\(|:where\(|:has\(|@layer|@container/);
  // One unknown selector in a list makes an old browser skip the whole rule.
  for (const [rule] of css.matchAll(/[^{}]*::backdrop[^{}]*\{/g)) assert.doesNotMatch(rule, /,/);
  for (const page of Object.values(await buildPages())) assert.doesNotMatch(page, /<(?:img|iframe|script|link)[^>]+(?:src|href)="(?!\/(?:pasofi\.css|place\.js|login\.js|status\.js)\?v=[0-9a-f]{8}")/);
});
test('a first page whose script got lost on the way is loaded once more, and only once', async () => {
  // The router drops every connection of a phone when it forgets the phone, also the one that carries login.js.
  // Without the script nobody asks for the bundle, and a phone with a bundle stays offline on a page about free minutes.
  const [, lost] = /<script src="\/login\.js" onerror="([^"]+)">/.exec(await read('login.html')), run = address => {
    // A browser goes to the new address as soon as the script changes this one.
    const location = new URL(address, 'https://login.pasofi.mobile.onesa.eu'), waits = [], window = vm.createContext({ location, setTimeout: (work, after) => waits.push({ work, after }) });
    vm.runInContext(lost, window);
    for (const { work, after } of waits) { assert.ok(after >= 1000, 'a moment later the router listens again'); vm.runInContext(work, window); }
    return [waits.length, location.pathname + location.search + location.hash];
  };
  assert.deepEqual(run('/login'), [1, '/login?1']); assert.deepEqual(run('/login#connect'), [1, '/login?1#connect']);
  for (const again of ['/login?1', '/login?1#connect']) assert.deepEqual(run(again), [0, again], 'if the file is missing for good, the page stays and can be used');
});
test('the first page works without its script, and names no number of free minutes as a promise', async () => {
  const source = await read('login.html');
  const eligible = render(source, { trial: 'yes', mac: phoneAddress });
  assert.match(eligible, /name="username" value="T-AA:BB:CC:DD:EE:FF"/);
  assert.match(eligible, /<h1>Your first<br>minutes are on us\.<\/h1><p>One tap and you are online\. No password to enter\.<\/p>/);
  assert.match(eligible, /<button>Start my free time →<\/button>/);
  assert.match(eligible, /Free time depends on how busy the network is: 2 to 10 minutes per device every 24 hours\. No payment or account needed\./);
  assert.match(eligible, /id="welcome" action="https:\/\/login\.pasofi\.mobile\.onesa\.eu\/login" method="post"/);
  assert.match(eligible, /<main data-mac="AA:BB:CC:DD:EE:FF" data-error="">/);
  assert.match(eligible, /<script src="\/place\.js"><\/script><script src="\/login\.js" onerror="[^"]+"><\/script><header>/); assert.equal(source.match(/<script/g).length, 2);
  const used = render(source, { trial: 'no' });
  assert.doesNotMatch(used, /Start my free time|id="welcome"/);
  for (const label of ['View bundles', 'Redeem a voucher']) assert.match(used, new RegExp(label));
  // A refused sign-in says nothing about the bundle, for example while a service is being replaced. So nobody is told to buy.
  for (const trial of ['yes', 'no']) { const failed = render(source, { trial, error: 'failed' }); assert.match(failed, /<p class="note" role="alert">We couldn’t connect you\./); assert.doesNotMatch(failed, /Wait for tomorrow|buy a bundle/); }
  assert.doesNotMatch(source, /\$\((?:link-orig|username|password|session-id|var)\)/);
});
test('a device that has used its free time is told so, and the policy script grants the time the pages promise', async () => {
  const page = render(await read('login.html'), { trial: 'no' });
  assert.match(page, /<h1>You have used up your free minutes for today\.<\/h1><p>Wait for tomorrow or buy a bundle to continue\. Voucher already redeemed\? Enter its code again\.<\/p>/);
  // A voucher redeemed in another window has never connected, so the router cannot know of it. The sentence that
  // says "buy" therefore says in the same place that nobody has to buy twice, also after PasoFi answered "none".
  for (const site of [{}, { siteLabel: 'Lawfield Farm', nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c' }]) {
    const told = await firstVisit('no', { answers: ['PF:none'] }, site);
    assert.equal(told.text(), 'Wait for tomorrow or buy a bundle to continue. Voucher already redeemed? Enter its code again.');
  }
  // With free minutes left nobody has to buy, so nothing is said.
  assert.doesNotMatch(render(await read('login.html'), { trial: 'yes' }), /already redeemed/);
  assert.match(page, /Free minutes return after 24 hours\./);
  assert.doesNotMatch(render(await read('login.html'), { trial: 'yes' }), /used up your free/);
  // The start value, and the upper limit in the trial user profile. portal/free-time changes only the first.
  const policy = await read('trial-policy.rsc');
  assert.match(policy, /trial-uptime-limit=10m trial-uptime-reset=1d/);
  assert.match(policy, /trial-uptime-limit\] != 10m/);
  // K0's trial user profile carried its own 5-minute session limit on 25 Dec 2026.
  assert.match(policy, /user profile set \$trial rate-limit="1M\/3M" session-timeout=10m/);
  assert.match(policy, /\$trial session-timeout\] != 10m/);
  for (const name of ['login.html', 'place.js', 'login.js', 'status.html', 'status.js', 'alogin.html', 'logout.html']) assert.doesNotMatch(await read(name), /\b5 minutes|five-minute|free 10 minutes|welcome time/i, name);
});
test('one first button signs in, signs up or reconnects, and carries no device address or credential', async () => {
  const source = await read('login.html');
  for (const vars of [{ trial: 'no', mac: 'AA:BB:CC:DD:EE:FF', ip: '10.5.50.9' }, { trial: 'no', error: 'failed', mac: 'AA:BB:CC:DD:EE:FF' }]) {
    const page = render(source, vars);
    const actions = [...page.matchAll(/<a (?:id="bundle" )?class="button[^"]*" href="([^"]+)">([^<]+)<\/a>/g)];
    assert.deepEqual(actions.map(match => match[2]), ['Sign in or sign up', 'View bundles', 'Redeem a voucher']);
    const link = actions[0];
    assert.match(link[0], /^<a id="bundle" class="button" /, 'only the first action is the main one');
    assert.equal(link[1], 'https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&amp;via=login.pasofi.mobile.onesa.eu');
    assert.doesNotMatch(link[1], /AA:BB|10\.5\.50|\$\(|username|password/);
    // Under the button: one bundle works on every device. Below: the same button reconnects,
    // also for a customer who bought without an account and so has nothing to sign in with.
    assert.match(page, /Sign in or sign up<\/a><p class="fine">Buy once, use it on all your devices\. Sign in on each one\. Each bundle says how many at once\.<\/p>/);
    assert.match(page, /Had a bundle\? Tap Sign in or sign up to see what is left\. A bundle bought on this phone needs no account\. To buy a voucher, ask a PasoFi agent\./);
    assert.doesNotMatch(page, /Reconnect my bundle/);
    assert.doesNotMatch(page, /http-equiv="refresh"/);
  }
  assert.doesNotMatch(render(source, { trial: 'yes', mac: 'AA:BB:CC:DD:EE:FF' }), /Sign in or sign up|Buy once/);
});
// Runs the static status.js against the rendered page, as the router serves both.
function statusPage(template, vars, supportsModal = true, notes = new Map(), hash = '') {
  const source = render(template, vars);
  assert.match(source, /<script src="\/status\.js"><\/script><\/body>/);
  assert.doesNotMatch(source, /<script>/);
  const text = id => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(source)[1];
  const page = { now: 0, opened: 0, events: {}, notes, left: [], asked: 0, router: { captive: false }, elements: { 'connection-title': {}, 'connection-message': {},
    expiry: { dataset: { left: /<dialog id="expiry"[^>]*data-left="([^"]*)"/.exec(source)[1] } },
    'expiry-title': { textContent: text('expiry-title') }, 'expiry-text': { textContent: text('expiry-text') } } };
  const { elements } = page;
  if (vars['login-by'] === 'trial') {
    elements.remaining = {};
    elements['trial-clock'] = {};
    elements.bundle = { href: unescaped(/<a id="bundle"[^>]* href="([^"]+)"/.exec(source)[1]) };
  } else assert.doesNotMatch(source, /id="bundle"/);
  if (supportsModal) elements.expiry.showModal = () => { page.opened++; elements.expiry.open = true; };
  page.document = { getElementById: id => elements[id] ?? null,
    addEventListener: (event, callback) => { const before = page.events[event]; page.events[event] = before ? () => { before(); callback(); } : callback; } };
  vm.runInNewContext(served(statusScript), {
    Date: { now: () => page.now },
    document: page.document,
    window: { addEventListener: (event, callback) => { page.events[event] = callback; } },
    localStorage: { setItem: (key, value) => notes.set(key, value), removeItem: key => notes.delete(key) },
    location: { hash, replace: url => page.left.push(url) },
    fetch: async (url, options) => { assert.equal(options.cache, 'no-store'); if (url === '/login') { page.tried = (page.tried ?? 0) + 1; if (page.dropped) throw Error('empty response'); return {}; } assert.equal(url, '/api'); page.asked++; if (page.router === 'held') return new Promise(() => {}); if (!page.router) throw Error('offline'); return { json: async () => page.router }; },
    setTimeout: (callback, wait) => { page.later = { callback, wait }; return page.later; }, clearTimeout: timer => { if (timer === page.later) page.later = undefined; },
    setInterval: callback => { page.tick = callback; return 42; },
    clearInterval: timer => { page.cancelled = timer; },
  });
  return Object.assign(page, { source, message: () => elements['connection-message'].textContent,
    /** Runs the timer that waits, and lets the router's answer arrive. */
    next: async () => { const { callback, wait } = page.later; page.later = undefined; page.now += wait; callback(); await settled(); return wait; } });
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('a free-time page that returns to the foreground after the end asks at once, and its dialog opens only without an answer', async () => {
  const state = statusPage(await read('status.html'),
    { 'login-by': 'trial', 'session-time-left-secs': '300' });
  const { source, elements } = state;
  const dialog = /<dialog[^>]*>([\s\S]*?)<\/dialog>/.exec(source)[1];
  assert.match(dialog, /#bundles" autofocus>View bundles/);
  assert.match(dialog, /#voucher">Redeem a voucher/);
  assert.match(dialog, /method="dialog"><button>Dismiss/);
  assert.equal(elements.remaining.textContent, '5:00');
  state.now = 65_000;
  state.tick();
  assert.equal(elements.remaining.textContent, '3:55');
  assert.equal(state.opened, 0);
  state.document.hidden = true;
  state.now = 330_000;
  state.tick();
  assert.equal(state.opened, 0);
  state.document.hidden = false;
  state.events.visibilitychange();
  state.events.pageshow();
  assert.equal(elements['connection-title'].textContent, 'You have used up your free minutes for today.');
  assert.equal(elements['trial-clock'].hidden, true);
  assert.equal(state.cancelled, 42);
  // The end is half a minute ago, so the router is asked at once.
  state.router = null;
  assert.equal(state.message(), 'Checking for your bundle…'); assert.equal(await state.next(), 0); assert.equal(state.opened, 0);
  while (state.asked < 9) await state.next();
  assert.deepEqual([state.opened, state.left, state.message()], [0, [], 'Checking for your bundle…']);
  for (let more = 0; more < 20; more++) await state.next();
  assert.deepEqual([state.opened, state.left, state.message()], [1, [], 'PasoFi does not answer. Join the Wi-Fi again.'], 'the dialog opened once');
});
test('after the free time the first page says what comes next, as soon as the router answers', async () => {
  const template = await read('status.html'), ended = (...more) => { const page = statusPage(template, { 'login-by': 'trial', 'session-time-left-secs': '300' }, ...more); page.now = 300_000; page.tick(); return page; };
  // The router answers the first, the third or a much later question. "Not online" has many reasons: no bundle, a paused
  // or a next one, an old connection that is still closing. Only the first page can ask for the reason, so nothing is claimed here.
  for (const [captive, to] of [[false, '/status'], [true, '/login']]) for (const asked of [1, 3, 9, 12]) {
    const page = ended(); page.router = null;
    assert.equal(page.elements['connection-title'].textContent, 'You have used up your free minutes for today.'); assert.equal(page.message(), 'Checking for your bundle…');
    assert.deepEqual([page.asked, page.opened, page.later.wait], [0, 0, 2000], 'at zero the router may still say "online" because of the free time');
    while (page.asked < asked - 1) await page.next();
    assert.deepEqual(page.left, [], 'without an answer the page stays: the router holds the phone, and the browser would show an error');
    page.router = { captive }; await page.next();
    assert.deepEqual([page.left, page.opened, page.later], [[to], asked > 10 ? 1 : 0, undefined], `question ${asked}`);
  }
  assert.doesNotMatch(template, /Wait for tomorrow/);
  // With PasoFi away the router answers after ten to thirteen seconds. Only a phone without any answer for longer reads the dialog.
  const silent = ended(); silent.router = null; const waits = []; while (!silent.opened) waits.push(await silent.next());
  assert.deepEqual([silent.now, silent.asked, silent.message()], [320_000, 10, 'PasoFi does not answer. Join the Wi-Fi again.']);
  assert.equal(silent.later.wait, 10_000, 'it goes on asking, so the page finds the way back by itself');
  // A question that stays without any answer does not stop the next one.
  const held = ended(); held.router = 'held'; for (let asked = 0; asked < 5; asked++) await held.next();
  assert.deepEqual([held.asked, held.left, held.opened], [5, [], 0]);
  // The router can still drop the next request. Then the first page would be the browser's own error, so it must have loaded once.
  const dropped = ended(); dropped.router = { captive: true }; dropped.dropped = true; await dropped.next(); await dropped.next();
  assert.deepEqual([dropped.asked, dropped.tried, dropped.left], [2, 2, []]); dropped.dropped = false; await dropped.next(); assert.deepEqual(dropped.left, ['/login']);
  // Several questions are answered at the same moment: the page moves on once, and asks no more.
  const many = ended(); many.router = { captive: true }; many.later.callback(); many.later.callback(); await settled();
  assert.deepEqual([many.asked, many.left, many.later], [2, ['/login'], undefined]);
  // An old browser without dialogs says the same on the page.
  const old = ended(false); old.router = null; while (old.asked < 10) await old.next(); assert.equal(old.message(), 'PasoFi does not answer. Join the Wi-Fi again.');
  // A connection with a bundle is not asked about here: it has its own way at its end.
  const paid = statusPage(template, { 'login-by': 'https', 'session-time-left-secs': '300' }); paid.now = 300_000; paid.tick();
  assert.deepEqual([paid.opened, paid.later.wait, paid.asked], [1, 35_000, 0]);
});

test('timed sessions prompt while open and untimed sessions stay online', async () => {
  const template = await read('status.html');
  const timed = statusPage(template, { 'login-by': 'https', 'session-time-left-secs': '2' });
  timed.now = 2000;
  timed.tick();
  assert.equal(timed.opened, 1);
  assert.equal(timed.elements['connection-title'].textContent, 'This session has ended.');
  // A paid session ends daily or at bundle expiry: lead with Reconnect, never imply the bundle is gone.
  assert.match(timed.elements['connection-message'].textContent, /Reconnect to continue/);
  const paidDialog = /<dialog[^>]*>([\s\S]*?)<\/dialog>/.exec(timed.source)[1];
  assert.match(paidDialog, /<a class="button" href="https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/connect#wifi\?reconnect=1&amp;via=login\.pasofi\.mobile\.onesa\.eu" autofocus>Reconnect my bundle/);
  assert.doesNotMatch(paidDialog, /welcome time/);
  const trialDialog = /<dialog[^>]*>([\s\S]*?)<\/dialog>/.exec(render(template, { 'login-by': 'trial', 'session-time-left-secs': '5' }))[1];
  assert.doesNotMatch(trialDialog, /Reconnect/);
  // The router stops half a minute before the bundle ends for PasoFi; then the first page leads on to the reason.
  assert.equal(timed.later.wait, 35_000);
  timed.elements.expiry.open = false; timed.later.callback(); assert.deepEqual(timed.left, [], 'a dismissed dialog stays dismissed');
  timed.elements.expiry.open = true; timed.later.callback(); assert.deepEqual(timed.left, ['/login']);
  const fallback = statusPage(template, { 'login-by': 'trial', 'session-time-left-secs': '0' }, false);
  assert.equal(fallback.message(), 'Checking for your bundle…'); assert.equal(fallback.later.wait, 2000);
  for (const duration of ['', '0', 'invalid']) {
    const untimed = statusPage(template, { 'login-by': 'https', 'session-time-left-secs': duration });
    assert.equal(untimed.tick, undefined);
    assert.equal(untimed.opened, 0);
  }
});
test('a paid connection leaves a note, and coming back without one leads on to the reason', async () => {
  const template = await read('status.html');
  // Unlimited time on this router and a running countdown alike: data can run out in both.
  for (const left of ['', '7200']) {
    const paid = statusPage(template, { 'login-by': 'https', 'session-time-left-secs': left });
    assert.equal(paid.notes.get('paid'), '1');
    paid.document.hidden = true; paid.events.visibilitychange(); await settled(); assert.equal(paid.asked, 0);
    paid.document.hidden = false; paid.events.visibilitychange(); await settled(); assert.equal(paid.asked, 1); assert.deepEqual(paid.left, []);
    paid.router = null; paid.events.visibilitychange(); await settled(); assert.deepEqual(paid.left, []);
    paid.router = { captive: true }; paid.events.visibilitychange(); await settled(); assert.deepEqual(paid.left, ['/login']);
  }
  const trial = statusPage(template, { 'login-by': 'trial', 'session-time-left-secs': '300' }, true, new Map([['paid', '1']]));
  assert.equal(trial.notes.size, 0);
  trial.router = { captive: true }; trial.events.visibilitychange(); await settled();
  assert.equal(trial.asked, 0); assert.deepEqual(trial.left, []);
});
test('sent here by PasoFi’s website during the free time, the status page leads straight on to the page that connects', async () => {
  const nasId = '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c', template = (await buildPages({ nasId }))['status.html'].replace(/\?v=[0-9a-f]{8}/g, '');
  const trial = statusPage(template, { 'login-by': 'trial', 'session-time-left-secs': '300' }, true, new Map(), '#connect');
  assert.deepEqual(trial.left, [`https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&via=login.pasofi.mobile.onesa.eu&nas=${nasId}`]);
  assert.equal(trial.elements['connection-title'].textContent, 'Connecting your bundle.');
  // Online with a bundle there is nothing to connect, and without the mark nobody is led away.
  assert.deepEqual(statusPage(template, { 'login-by': 'mac', 'session-time-left-secs': '300' }, true, new Map(), '#connect').left, []);
  assert.deepEqual(statusPage(template, { 'login-by': 'trial', 'session-time-left-secs': '300' }).left, []);
});
test('Disconnect takes the note away, so the first page never leads that customer back online', async () => {
  const pages = await buildPages({}), notes = new Map([['paid', '1']]), localStorage = { removeItem: key => notes.delete(key) };
  const scripts = vars => [...render(pages['logout.html'], vars).matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  // Ending the free time for a bundle passes this page as well, and that connection goes on.
  assert.doesNotMatch(scripts({ var: 'synthetic-user', 'session-id': 'synthetic-pass', 'login-by': 'trial' }).join(), /paid/);
  const [script, ...more] = scripts({ 'login-by': 'https' }); assert.deepEqual(more, []);
  vm.runInNewContext(script, { localStorage }); assert.equal(notes.size, 0);
  // The connection was ended on purpose, so it is no connection that did not hold: the first page asks at once again,
  // and a customer with a waiting bundle reads about it instead of free time or "buy", however soon they come back.
  for (const trial of ['yes', 'no']) {
    const session = new Map(); await firstVisit(trial, { answers: [true], session, now: 1e9 }); assert.equal(session.size, 1);
    vm.runInNewContext(script, { localStorage, sessionStorage: { removeItem: key => session.delete(key) } });
    const back = await firstVisit(trial, { answers: ['PF:paused'], session, now: 1e9 + 5_000 });
    assert.deepEqual([back.sent, back.submitted, back.title()], [[again], 0, 'Your bundle is waiting.']);
  }
  // A sign-in window without storage still shows the page.
  vm.runInNewContext(script, {});
});
test('installer escapes templates, preserves the original folder, and changes no access controls', async () => {
  assert.equal(routerString('$x"\\\n'), '"\\$x\\"\\\\\\n"');
  assert.equal(routerString('→'), '"\\E2\\86\\92"');
  const script = await buildInstall({ source: 'old-portal', target: 'new-portal', profile: 'https-pilot' });
  assert.ok(script.indexOf('A separate portal override is active') < script.indexOf('/file set'));
  assert.ok(script.lastIndexOf('Portal file verification failed') < script.indexOf('profile set [find name=$profile] html-directory=$target'));
  for (const page of ['api.json', 'rlogin.html', 'fstatus.html', 'flogout.html', 'flogin.html']) {
    assert.ok(script.includes(`/${page}"`), page);
  }
  assert.match(script, /\\\$\(mac\)/);
  assert.doesNotMatch(script.replaceAll("+'&password=')}", ''), /\/file remove|login-by=|\/ip firewall|walled-garden|password=/);
  await assert.rejects(buildInstall({ source: 'a', target: 'a', profile: 'p' }));
  await assert.rejects(buildInstall({ source: 'a', target: 'b"; :error "bad', profile: 'p' }));
  for (const [source, target, profile] of [['a', 'a/nested', 'p'], ['a/nested', 'a', 'p'], ['a', '../b', 'p'], ['/a', 'b', 'p'], ['a', 'b', undefined]]) {
    await assert.rejects(buildInstall({ source, target, profile }));
  }
});

test('default welcome output preserves the existing templates byte for byte', async () => {
  const pages = await buildPages();
  const fallback = { 'fstatus.html': 'rlogin.html', 'flogout.html': 'rlogin.html', 'flogin.html': 'login.html' };
  const file = async name => name.endsWith('.js') ? served(await read(name)) : read(name);
  const mark = async name => createHash('sha256').update(await file(name)).digest('hex').slice(0, 8);
  const marks = Object.fromEntries(await Promise.all(['pasofi.css', 'place.js', 'login.js', 'status.js'].map(async name => [name, await mark(name)])));
  // Browsers keep styles and scripts for a year, so only a new address brings a changed file.
  const marked = text => text.replace(/="\/(pasofi\.css|place\.js|login\.js|status\.js)"/g, (_, name) => `="/${name}?v=${marks[name]}"`);
  for (const [name, content] of Object.entries(pages)) assert.equal(content, marked(await file(fallback[name] ?? name)), name);
  // Only whole lines are left out, and no line of a page's text begins like a comment.
  for (const name of ['place.js', 'login.js', 'status.js']) { assert.doesNotMatch(pages[name], /^\s*\/\//m); assert.doesNotMatch(await read(name), /`/); }
  for (const name of ['login.html', 'flogin.html']) assert.match(pages[name], /href="\/pasofi\.css\?v=[0-9a-f]{8}"><script src="\/place\.js\?v=[0-9a-f]{8}"><\/script><script src="\/login\.js\?v=[0-9a-f]{8}" onerror="/);
  assert.match(pages['status.html'], /<script src="\/status\.js\?v=[0-9a-f]{8}"><\/script><\/body>/);
});

test('every page spells the PasoFi brand with a capital F', async () => {
  const pages = await buildPages();
  for (const [name, content] of Object.entries(pages)) assert.doesNotMatch(content, /Pasofi|Paso<b>fi<\/b>/, name);
  for (const name of ['login.html', 'status.html', 'logout.html']) assert.match(pages[name], /Paso<b>Fi<\/b>/, name);
});

test('site-specific pages keep every login, countdown and app link on its selected origin', async () => {
  const site = { siteLabel: 'Lawfield Farm', hotspotOrigin: 'https://hotspot-lawfield.example.com', appOrigin: 'https://portal.example.com/' };
  const pages = await buildPages(site);
  const all = Object.values(pages).join('\n');
  assert.doesNotMatch(all, /Kuwadzana|https:\/\/(?:hotspot\.)?pasofi\.onesa\.eu/);
  for (const name of ['login.html', 'status.html']) assert.match(pages[name], /<span class="place">Lawfield Farm<\/span>/);
  const eligible = render(pages['login.html'], { trial: 'yes', mac: 'AA:BB:CC:DD:EE:FF' });
  assert.match(eligible, /action="https:\/\/hotspot-lawfield\.example\.com\/login" method="post"/);
  assert.match(eligible, /name="username" value="T-AA:BB:CC:DD:EE:FF"/);
  for (const name of ['login.html', 'flogin.html', 'status.html', 'logout.html']) {
    const page = render(pages[name], { trial: 'no' });
    assert.match(page, /href="https:\/\/portal\.example\.com\/connect#bundles"/);
    assert.match(page, /href="https:\/\/portal\.example\.com\/connect#voucher"/);
  }
  for (const name of ['login.html', 'flogin.html']) {
    assert.match(render(pages[name], { trial: 'no' }), /href="https:\/\/portal\.example\.com\/connect#wifi\?reconnect=1&amp;via=hotspot-lawfield\.example\.com">Sign in or sign up/);
  }
  assert.match(pages['alogin.html'], /content="0;url=https:\/\/hotspot-lawfield\.example\.com\/status"/);
  const installer = await buildInstall({ source: 'hotspot', target: 'flash/lawfield-welcome', profile: 'lawfield-https', site });
  assert.match(installer, /dns-name\] != "hotspot-lawfield\.example\.com"/);
  assert.doesNotMatch(installer.replaceAll("+'&password=')}", ''), /login-by=|\/ip firewall|walled-garden|\/radius|disabled=no|password=/);
  // Swapping the two default names must not replace an inserted origin twice.
  const swapped = await buildPages({ hotspotOrigin: 'https://hotspot.pasofi.mobile.onesa.eu', appOrigin: 'https://login.pasofi.mobile.onesa.eu' });
  assert.match(swapped['login.html'], /action="https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/login"/);
  assert.match(swapped['login.html'], /href="https:\/\/login\.pasofi\.mobile\.onesa\.eu\/connect#voucher"/);
  assert.match(swapped['login.html'], /connect#wifi\?reconnect=1&amp;via=hotspot\.pasofi\.mobile\.onesa\.eu"/);
});

test('captive network detection and status retries lead to the site’s trusted login after expiry', async () => {
  for (const site of [
    { siteLabel: 'Kuwadzana', hotspotOrigin: 'https://kuwadzana.example.net' },
    { siteLabel: 'Goromonzi', hotspotOrigin: 'https://goromonzi.example.net' },
  ]) {
    const pages = await buildPages({ ...site, appOrigin: 'https://portal.example.net' });
    for (const name of ['rlogin.html', 'fstatus.html', 'flogout.html']) {
      const response = {};
      const page = render(pages[name], { 'link-orig': 'https://outside.example.net/?session=private' }, response);
      assert.equal(response.status, 302);
      assert.equal(response.headers.Location, `${site.hotspotOrigin}/login`);
      assert.match(page, /href="https:\/\/portal\.example\.net\/connect#voucher"/);
      assert.doesNotMatch(page, /outside\.example\.net|session=private/);
    }

    const response = {};
    const venue = { 'venue-info-url': 'https://portal.example.net/connect' };
    const active = { 'logged-in': 'yes', 'session-timeout-secs': '167', 'remain-bytes-total': '8123' };
    assert.deepEqual(JSON.parse(render(pages['api.json'], active, response)), {
      ...venue, captive: false, 'user-portal-url': `${site.hotspotOrigin}/status`,
      'seconds-remaining': 167, 'bytes-remaining': 8123,
    });
    assert.deepEqual(response.headers, { 'Content-Type': 'application/captive+json', 'Cache-Control': 'private, no-store' });
    for (const state of [{ 'logged-in': 'yes', 'session-timeout-secs': '0' }, { 'logged-in': 'yes' }]) {
      assert.deepEqual(JSON.parse(render(pages['api.json'], state)), {
        ...venue, captive: false, 'user-portal-url': `${site.hotspotOrigin}/status`,
      });
    }
    assert.deepEqual(JSON.parse(render(pages['api.json'], { ...active, 'logged-in': 'no' })), {
      ...venue, captive: true, 'user-portal-url': `${site.hotspotOrigin}/login`,
    });
  }
});

test('site inputs reject unsafe origins and escape HTML and RouterOS portal tokens', async () => {
  const unsafe = ['http://portal.example.com', 'javascript:alert(1)', 'https://user:password@portal.example.com',
    'https://portal.example.com:443', 'https://portal.example.com:8443', 'https://portal.example.com/connect',
    'https://portal.example.com?x=1', 'https://portal.example.com#voucher', 'https://portal.example.com//',
    'https://portal.example.com/../', 'https://portal.example.com/%22', 'https://portal.example.com/\n',
    ' https://portal.example.com', 'https://portal.example.com"; /system reboot', 'https://$(error).example.com',
    'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://bad..example.com', null, 443];
  for (const origin of unsafe) for (const field of ['hotspotOrigin', 'appOrigin']) {
    await assert.rejects(buildPages({ [field]: origin }), `${field}: ${String(origin)}`);
  }
  await assert.rejects(buildPages({ hotspotOrigin: 'https://portal.example.com', appOrigin: 'https://portal.example.com/' }));
  for (const siteLabel of ['', '   ', ' leading', 'trailing ', 'a'.repeat(81), 'line\nbreak', 'hidden\u202Etext', null]) {
    await assert.rejects(buildPages({ siteLabel }));
  }
  await assert.rejects(buildPages({ privateKey: 'DO_NOT_COPY' }));
  const siteLabel = 'Lawfield & <West> "\' $(error) \\';
  const pages = await buildPages({ siteLabel });
  for (const name of ['login.html', 'status.html']) {
    assert.ok(pages[name].includes('<span class="place">Lawfield &amp; &lt;West&gt; &quot;&#39; &#36;(error) \\</span>'));
    assert.doesNotMatch(pages[name].replace('data-error="$(error)"', ''), /<West>|\$\(error\)/);
  }
  const script = await buildInstall({ source: 'hotspot', target: 'new-hotspot', profile: 'https', site: { siteLabel } });
  assert.match(script, /&#36;\(error\)/);
  assert.doesNotMatch(script, /DO_NOT_COPY|<West>/);
});

test('CLI uses the public site config, writes a private new file and refuses overwrite or malformed input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pasofi-welcome-'));
  try {
    const config = join(dir, 'site.json'), output = join(dir, 'welcome.rsc');
    await writeFile(config, JSON.stringify({ siteLabel: 'Lawfield Farm', hotspotOrigin: 'https://lawfield.example.com', appOrigin: 'https://portal.example.com' }));
    const cli = fileURLToPath(new URL('./build-install.mjs', import.meta.url));
    const args = [cli, 'hotspot', 'flash/lawfield-welcome', 'https-pilot', output, config];
    const generated = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
    const text = await readFile(output, 'utf8');
    assert.match(text, /Lawfield Farm/);
    assert.match(text, /dns-name\] != "lawfield\.example\.com"/);
    assert.equal((await stat(output)).mode & 0o777, 0o600);
    const copy = join(dir, 'welcome-copy.rsc');
    assert.equal(await readFile(copy, 'utf8'), buildCopy({ source: 'hotspot', target: 'flash/lawfield-welcome' }));
    assert.equal((await stat(copy)).mode & 0o777, 0o600);
    assert.notEqual(spawnSync(process.execPath, args, { encoding: 'utf8' }).status, 0);
    assert.equal(await readFile(output, 'utf8'), text);
    await writeFile(config, 'not-json-DO_NOT_ECHO');
    const invalid = spawnSync(process.execPath, [cli, 'hotspot', 'new-portal', 'https', join(dir, 'bad.rsc'), config], { encoding: 'utf8' });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Invalid site configuration JSON/);
    assert.doesNotMatch(invalid.stderr, /DO_NOT_ECHO/);
    for (const name of ['bad.rsc', 'bad-copy.rsc']) await assert.rejects(stat(join(dir, name)), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('logout leads with Reconnect and each site’s pages name their hotspot', async () => {
  assert.match(await read('logout.html'), /<a class="button" href="https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/connect#wifi\?reconnect=1&amp;via=login\.pasofi\.mobile\.onesa\.eu">Reconnect my bundle<\/a>/);
  const nasId = '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c';
  const pages = await buildPages({ siteLabel: 'L'.repeat(80), nasId, hotspotOrigin: 'https://login.goromonzi-site.pasofi.mobile.onesa.eu', appOrigin: 'https://hotspot.pasofi.mobile.onesa.eu' });
  for (const name of ['login.html', 'status.html', 'logout.html']) {
    const links = [...pages[name].matchAll(/href="([^"]*reconnect=1[^"]*)"/g)].map(match => match[1]);
    assert.ok(links.length, name);
    for (const link of links) assert.equal(link, `https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&amp;via=login.goromonzi-site.pasofi.mobile.onesa.eu&amp;nas=${nasId}`);
  }
  // buildPages refuses more than 4,000 bytes, the router upload limit. This is the longest label and name in use.
  for (const [name, page] of Object.entries(pages)) assert.ok(Buffer.byteLength(page) < 4000, `${name} has ${Buffer.byteLength(page)} bytes`);
  // Every customer-app link names the hotspot, so Safari (where an iPhone opens
  // these links during welcome time) can preselect it later.
  for (const [name, page] of Object.entries(pages)) {
    for (const [, link] of page.matchAll(/href="(https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/[^"]*)"/g)) assert.match(link, new RegExp(`[?&;]nas=${nasId}$`), `${name}: ${link}`);
  }
  assert.match(pages['status.html'], new RegExp(`href="https://hotspot\\.pasofi\\.mobile\\.onesa\\.eu/connect#bundles\\?nas=${nasId}"`));
  assert.match(pages['rlogin.html'], new RegExp(`href="https://hotspot\\.pasofi\\.mobile\\.onesa\\.eu/connect#voucher\\?nas=${nasId}"`));
  for (const [name, page] of Object.entries(await buildPages({}))) if (name !== 'login.js') assert.doesNotMatch(page, /nas=/, name);
  for (const bad of ['', 'ABCDEF12-8f9e-4c71-9b0b-3c2f6f1a2b3c', 'not-a-uuid', 7]) await assert.rejects(buildPages({ nasId: bad }));
});

test('a bundle holder on welcome time stays online until the bundle sign-in', async () => {
  const template = await read('status.html');
  const trial = render(template, { 'login-by': 'trial', 'session-time-left-secs': '200' });
  // Signing in to PasoFi needs internet, so this link must not end the free time.
  assert.match(trial, /<a id="bundle" class="button secondary" href="https:\/\/hotspot\.pasofi\.mobile\.onesa\.eu\/connect#wifi\?reconnect=1&amp;via=login\.pasofi\.mobile\.onesa\.eu">I already have a bundle<\/a>/);
  assert.doesNotMatch(render(template, { 'login-by': 'https', 'session-time-left-secs': '200' }), /I already have a bundle/);
});

// Runs the script of alogin.html. The window's notes stay between its steps.
function signedIn(page, { session = new Map(), notes = new Map(), storage = true } = {}) {
  const done = { submitted: 0, left: [] };
  const keep = map => new Proxy({}, { get: (_, key) => key === 'removeItem' ? name => map.delete(name) : map.get(key), set: (_, key, value) => map.set(key, value) && true });
  vm.runInNewContext(/<script>([\s\S]*?)<\/script><\/body>/.exec(page)[1], {
    document: { getElementById: id => page.includes(`<form id="${id}"`) ? { submit: () => done.submitted++ } : null,
      querySelector: () => ({ getAttribute: name => new RegExp(`${name}="([^"]*)"`).exec(page)[1].replaceAll('&amp;', '&') }) },
    location: { replace: url => done.left.push(url) }, ...(storage ? { sessionStorage: keep(session), localStorage: keep(notes) } : {}) });
  return done;
}
test('the page PasoFi asked for is shown after the sign-in, and no other address', async () => {
  const pages = await buildPages(), usage = 'https://hotspot.pasofi.mobile.onesa.eu/connect#usage?nas=0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c';
  const at = (to, vars = { 'login-by': 'https' }) => render(pages['alogin.html'], { 'link-redirect': to, ...vars }), notes = new Map();
  assert.deepEqual(signedIn(at(usage), { notes }).left, [usage]);
  assert.equal(notes.get('paid'), '1', 'the same note status.js would have left');
  assert.deepEqual(signedIn(at(usage), { storage: false }).left, [usage]);
  // RouterOS passes on any dst. Apps and the first page send none or the status page.
  for (const other of ['https://login.pasofi.mobile.onesa.eu/status', 'https://example.com/', 'https://hotspot.pasofi.mobile.onesa.eu.example.com/', 'https://hotspot.pasofi.mobile.onesa.eu@example.com/',
    'http://hotspot.pasofi.mobile.onesa.eu/connect', 'javascript:alert(1)', '//example.com', '']) {
    const plain = new Map();
    assert.deepEqual(signedIn(at(other), { notes: plain }).left, ['/status'], other); assert.equal(plain.size, 0);
  }
  // Free time is ended first. The router forgets the wish on the way, the window does not.
  const session = new Map(), bundle = { var: 'synthetic-user', 'session-id': 'synthetic-pass' };
  assert.deepEqual(signedIn(at(usage, bundle), { session }), { submitted: 1, left: [] });
  assert.deepEqual([...session], [['to', usage]]);
  assert.deepEqual(signedIn(at('https://login.pasofi.mobile.onesa.eu/status'), { session }).left, [usage]);
  assert.equal(session.size, 0, 'used once');
  // Without a wish of its own, an older one of this window does not count.
  session.set('to', usage);
  signedIn(at('https://login.pasofi.mobile.onesa.eu/status', bundle), { session }); assert.equal(session.size, 0);
  const site = await buildPages({ hotspotOrigin: 'https://login.example.net', appOrigin: 'https://portal.example.net' });
  assert.deepEqual(signedIn(render(site['alogin.html'], { 'login-by': 'https', 'link-redirect': usage })).left, ['/status']);
  assert.deepEqual(signedIn(render(site['alogin.html'], { 'login-by': 'https', 'link-redirect': 'https://portal.example.net/connect#usage' })).left, ['https://portal.example.net/connect#usage']);
});
test('the status page shows a bundle’s data left and end, in PasoFi’s own units', async () => {
  const template = await read('status.html'), shown = vars => {
    const page = render(template, { 'login-by': 'mac', 'session-time-left-secs': '', ...vars });
    const data = { dataset: { bytes: /id="data" data-bytes="([^"]*)"/.exec(page)[1] }, innerHTML: /id="data"[^>]*>([^<]*)</.exec(page)[1],
      get textContent() { return this.innerHTML; }, set textContent(text) { this.innerHTML = text; } };
    const button = { href: unescaped(/<a class="button" href="([^"]+)"/.exec(page)[1]) };
    const ends = { dataset: { text: /id="ends" data-text="([^"]*)" hidden/.exec(page)[1] }, hidden: true, lastElementChild: {} };
    vm.runInNewContext(statusScript, { Date: class extends Date { toLocaleString(locale, options) { return super.toLocaleString(locale, { ...options, timeZone: 'Africa/Harare' }); } },
      document: { getElementById: id => ({ data, ends })[id] ?? null, addEventListener() {}, querySelector: selector => (assert.equal(selector, 'a.button'), button) }, window: { addEventListener() {} } });
    return [data.textContent, ends.hidden ? null : ends.lastElementChild.textContent];
  };
  assert.deepEqual(shown({ 'remain-bytes-total': '1899998120', 'remain-bytes-total-nice': '1811.9 MiB', radius18: 'PF:ends=2027-01-07T16:40:00Z' }), ['1.899 GB', 'Thu 7 Jan, 18:40']);
  assert.deepEqual(shown({ 'remain-bytes-total-nice': 'unlimited', radius18: 'PF:ends=2027-01-07T16:40:00Z' }), ['unlimited', 'Thu 7 Jan, 18:40']);
  // A sign-in from before the server sent the end, a router that does not know the word, and nonsense.
  for (const radius18 of ['', '$(radius18)', 'PF:ends=soon', 'Welcome']) assert.deepEqual(shown({ 'remain-bytes-total': '190000000', radius18 }), ['0.190 GB', null], radius18);
  // Several phones share this bundle, so the router's number is only this phone's part. PasoFi knows what is left.
  const shared = '<a href="https://hotspot.pasofi.mobile.onesa.eu/connect#usage">See in PasoFi</a>';
  for (const data of [{ 'remain-bytes-total': '1899998120' }, { 'remain-bytes-total-nice': 'unlimited' }]) assert.deepEqual(shown({ ...data, radius18: 'PF:ends=2027-01-07T16:40:00Z;phones=3' }), [shared, 'Thu 7 Jan, 18:40']);
  assert.deepEqual(shown({ 'remain-bytes-total': '1899998120', radius18: 'PF:ends=2027-01-07T16:40:00Z;phones=1' }), ['1.899 GB', 'Thu 7 Jan, 18:40']);
  assert.deepEqual(shown({ 'remain-bytes-total': '1899998120', radius18: 'PF:ends=2027-01-07T16:40:00Z;later=5' }), ['1.899 GB', 'Thu 7 Jan, 18:40']);
  const paid = render(template, { 'login-by': 'mac' }), free = render(template, { 'login-by': 'trial' });
  assert.match(paid, /Your bundle is active\. To see this page again, open login\.pasofi\.mobile\.onesa\.eu on PasoFi Wi-Fi\./);
  assert.doesNotMatch(paid, /You can close this page/);
  assert.match(free, /You can close this page/); assert.doesNotMatch(free, /Data left|id="ends"/);
});
test('the apps still read the hotspot from the router’s pages, signed in or not', async () => {
  const nasId = '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c', pages = await buildPages({ nasId });
  const app = new URL('../../../../pasofi-frontend/mobile/', import.meta.url);
  const android = await readFile(new URL('android/app/src/main/java/onesa/pasofi/RouterLoginPages.java', app), 'utf8'), ios = await readFile(new URL('ios/App/App/CustomerApiPolicy.swift', app), 'utf8');
  const wanted = String.raw`[?&;]nas=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-zA-Z-])`;
  assert.ok(android.includes(wanted) && ios.includes(wanted), 'both apps look for the same text');
  const named = page => [...new Set([...page.matchAll(new RegExp(wanted, 'g'))].map(match => match[1]))];
  // They read without running scripts, so the links must be in the page itself.
  for (const vars of [{ trial: 'yes' }, { trial: 'no' }, { trial: 'yes', error: 'PF:used-up' }, { trial: 'no', error: 'failed' }]) for (const name of ['login.html', 'flogin.html']) assert.deepEqual(named(render(pages[name], vars)), [nasId]);
  for (const vars of [{ 'login-by': 'trial' }, { 'login-by': 'https' }, { 'login-by': 'mac', radius18: 'PF:ends=2027-01-07T16:40:00Z' }]) assert.deepEqual(named(render(pages['status.html'], vars)), [nasId]);
});

// RouterOS 7.25.1 keeps the running session when a phone that is already online
// posts another sign-in: alogin.html is served with an empty login-by, even for a
// wrong password. Only the page's own var and session-id fields come through.
test('a bundle sign-in during welcome time ends the welcome and signs in once more', async () => {
  const pages = await buildPages({ hotspotOrigin: 'https://hotspot-lawfield.example.com' });
  const bundle = { var: 'synthetic-user', 'session-id': 'synthetic-pass' };
  const ignored = render(pages['alogin.html'], { ...bundle, 'login-by': '' });
  assert.match(ignored, /<form id="switch" action="https:\/\/hotspot-lawfield\.example\.com\/logout" method="post"><input type="hidden" name="var" value="synthetic-user"><input type="hidden" name="session-id" value="synthetic-pass"><button/);
  assert.deepEqual(signedIn(ignored), { submitted: 1, left: [] });
  assert.doesNotMatch(ignored, /http-equiv="refresh"|You’re connected/);
  const ended = render(pages['logout.html'], { ...bundle, 'login-by': 'trial' });
  assert.match(ended, /<form id="switch" action="https:\/\/hotspot-lawfield\.example\.com\/login" method="post"><input type="hidden" name="username" value="synthetic-user"><input type="hidden" name="password" value="synthetic-pass"><button/);
  // After a connection by address RouterOS refuses every sign-in for up to 1.5 seconds without asking PasoFi.
  for (const [how, wait] of [['trial', 0], ['https', 0], ['mac', 3000]]) {
    const waits = []; let submitted = 0;
    const [script] = [...render(pages['logout.html'], { ...bundle, 'login-by': how }).matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
    vm.runInNewContext(script, { document: { getElementById: () => ({ submit: () => submitted++ }) }, setTimeout: (run, after) => waits.push({ run, after }) });
    assert.deepEqual([waits.length, waits[0].after, submitted], [1, wait, 0], how); waits[0].run(); assert.equal(submitted, 1);
  }
  // The second sign-in carries no copies, so a router that ignores it again cannot loop.
  assert.doesNotMatch(ended, /name="(?:var|session-id)"|A little pause/);
  // Every ordinary visit is unchanged: a first sign-in, a bundle sign-in, a second look, a plain logout.
  for (const vars of [{ 'login-by': 'trial' }, { ...bundle, 'login-by': 'https' }, {}]) {
    const page = render(pages['alogin.html'], vars);
    // Also without scripts the phone goes on to the router's own page.
    assert.match(page, /<noscript><meta http-equiv="refresh" content="0;url=https:\/\/hotspot-lawfield\.example\.com\/status"><\/noscript>/);
    assert.match(page, /You’re connected\./);
    assert.doesNotMatch(page, /<form|synthetic/);
    assert.deepEqual(signedIn(page), { submitted: 0, left: ['/status'] });
  }
  const plain = render(pages['logout.html'], { 'login-by': 'https' });
  assert.match(plain, /Reconnect my bundle/); assert.doesNotMatch(plain, /<form|synthetic/);
  for (const name of ['alogin.html', 'logout.html']) {
    const response = {}; render(pages[name], bundle, response);
    assert.equal(response.headers['Cache-Control'], 'no-store', name + ' can hold sign-in details');
  }
});

test('status.js is served without its comments and reads the time left from the page', async () => {
  const pages = await buildPages({ siteLabel: 'Lawfield Farm', hotspotOrigin: 'https://lawfield.example.com', appOrigin: 'https://portal.example.com' });
  assert.equal(pages['status.js'], served(statusScript));
  // No RouterOS tokens or addresses: the router serves this file as it is.
  assert.doesNotMatch(statusScript, /\$|https?:|<\/?script/);
  assert.match(pages['status.html'], /<dialog id="expiry" aria-labelledby="expiry-title" data-left="\$\(session-time-left-secs\)">/);
  const script = await buildInstall({ source: 'old-portal', target: 'new-portal', profile: 'https-pilot' });
  assert.ok(script.includes('/status.js"'));
});

test('welcome time warns once in its last minute; paid sessions never do', async () => {
  const template = await read('status.html');
  const trial = statusPage(template, { 'login-by': 'trial', 'session-time-left-secs': '300' });
  const message = trial.elements['connection-message'];
  trial.now = 239_000; trial.tick();
  assert.equal(message.textContent, undefined);
  trial.now = 240_000; trial.tick();
  assert.equal(message.textContent, 'Less than a minute left. Buy, redeem or reconnect now to stay online.');
  message.textContent = 'unchanged';
  trial.now = 250_000; trial.tick();
  assert.equal(message.textContent, 'unchanged');
  trial.now = 300_000; trial.tick();
  assert.equal(message.textContent, 'Checking for your bundle…');
  trial.router = { captive: true }; await trial.next();
  assert.deepEqual([trial.left, trial.opened], [['/login'], 0]);
  const paid = statusPage(template, { 'login-by': 'https', 'session-time-left-secs': '90' });
  paid.now = 45_000; paid.tick();
  assert.equal(paid.elements['connection-message'].textContent, undefined);
});

test('iPhone customers see how to turn off Private Relay and how to rejoin after welcome time', async () => {
  const pages = await buildPages({ siteLabel: 'Lawfield Farm', nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c' });
  const rejoin = /If pages stop loading after it, tap Forget This Network there, then join PasoFi again\./;
  // Only K0 blocks Apple's relay names, so only K0 iPhones get Apple's prompt;
  // at G0 customers turn the per-network switch off themselves.
  const relay = /If it asks about iCloud Private Relay, tap Use Without Private Relay\./;
  const tracking = /If Connect or a PasoFi page does not open, open Settings › Wi-Fi, tap ⓘ next to PasoFi and turn off Limit IP Address Tracking/;
  const short = /iPhone not loading pages\? Forget PasoFi in Settings › Wi-Fi, then join again\./;
  for (const name of ['login.html', 'flogin.html']) for (const vars of [{ trial: 'yes', mac: 'AA:BB:CC:DD:EE:FF' }, { trial: 'no' }, { trial: 'no', error: 'failed' }]) {
    const page = render(pages[name], vars);
    assert.match(page, /<details><summary>Using an iPhone\?<\/summary>/);
    assert.match(page, rejoin);
    assert.match(page, tracking);
    assert.match(page, relay);
    assert.match(page, /Use Other Network takes you off PasoFi\./);
    assert.match(page, /Buy, redeem or reconnect before your free time ends\./);
  }
  const trial = render(pages['status.html'], { 'login-by': 'trial', 'session-time-left-secs': '200' });
  assert.match(trial, /Your free time is active\. You can close this page and start browsing\. Buy, redeem or reconnect before it ends\./);
  assert.match(trial, /turn off Limit IP Address Tracking\. If your free time runs out and pages stop loading, tap Forget This Network there, then join PasoFi again\./);
  assert.match(trial, tracking);
  assert.match(trial, relay);
  // A paid session can end on an iPhone in the same way, so the dialog covers both.
  const paid = render(pages['status.html'], { 'login-by': 'https', 'session-time-left-secs': '200' });
  for (const page of [trial, paid]) assert.match(dialogOf(page), short);
  assert.doesNotMatch(paid.replace(dialogOf(paid), ''), /iPhone|Private Relay|Forget/);
  assert.match(pages['logout.html'], short);
  // Help text stays plain: no exclamation marks.
  for (const page of [render(pages['login.html'], { trial: 'no' }), trial, pages['logout.html']]) {
    assert.doesNotMatch(page.replace(/<script[\s\S]*?<\/script>/g, ''), /!(?!doctype)/i);
  }
});

// Copying a whole portal folder crashes RouterOS 7.25.1's file service and leaves
// one file out: K0 on 28 Nov, 22 Dec and twice on 25 Dec 2026, and every time on
// a virtual router with K0's files. Files are copied one at a time, with a pause.
test('portal files are copied one at a time by their own script, never as a folder', async () => {
  const site = { siteLabel: 'Kuwadzana', nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c' };
  const { pieces, full } = await buildRelease({ release: '20261221', site });
  assert.equal(full, undefined, 'no form copies and edits in one import');
  const single = await buildInstall({ source: 'old-portal', target: 'new-portal', profile: 'https-pilot' });
  const copy = buildCopy({ source: 'old-portal', target: 'new-portal' });
  for (const script of [pieces[0], copy]) {
    // Only files are listed, each copy goes to a full file name, and the router
    // rests after each one. What is already there is skipped, so a run that was
    // interrupted can simply be repeated.
    assert.deepEqual(script.match(/\/file copy[^;]*;/g), ['/file copy $n name=($target . "/" . $rel);']);
    assert.match(script, /:while \(\$tries > 0 and \$tries < 5\) do=\{ :do \{ \/file copy [^\n]*:set tries 0 \} on-error=\{ :set tries \(\$tries \+ 1\);[^\n]*:delay 3s \} \}\n:if \(\$tries > 0\) do=\{ :error \("Stopped at "/);
    assert.match(script, /in=\[\/file find where name~\("\^" \. \$prefix\) type!="directory"\]/);
    assert.match(script, /\(\$have->\$rel\)\] = "nothing"\) do=\{[\s\S]*\/file copy [\s\S]*:set copied \(\$copied \+ 1\); :delay 2s \}\n\}/);
    assert.ok(script.indexOf('already uses the new folder') < script.indexOf('/file copy'));
    assert.doesNotMatch(script, /\/file (?:add|set|remove)|profile set/);
    assert.equal(script.match(/\/file find/g).length, 3);
  }
  for (const script of [...pieces.slice(1), single]) assert.doesNotMatch(script, /\/file copy/);
  assert.match(single, /Run the copy script first; nothing changed/);
  assert.match(single, /A HotSpot profile already uses the target/);
  for (const names of [{ source: 'a', target: 'a' }, { source: 'a', target: 'a/b' }, { source: 'a', target: '../b' }, { source: 'a', target: 'b"; :error "bad' }, { source: 'a' }]) {
    assert.throws(() => buildCopy(names));
  }
  // The check only reads, and runs again before any script that switches.
  assert.doesNotMatch(pieces[1], /\/file (?:add|set)|profile set/);
  for (const script of [pieces[1], pieces.at(-1), single]) {
    const check = script.indexOf('Missing copied file'), size = script.indexOf('Incomplete copy of'), bind = script.indexOf('html-directory=$target\n');
    assert.ok(check > 0 && size > check && (bind < 0 || size < bind));
    // Pages this release writes may differ in size when a part is run again.
    for (const name of Object.keys(await buildPages(site))) assert.ok(/:local pages \{([^}]*)\}/.exec(script)[1].includes(`"${name}"`), name);
  }
  assert.ok(single.indexOf('Incomplete copy of') < single.indexOf('/file set'));
});

test('a release installs over whichever dated folder is live, in small verified pieces', async () => {
  const site = { siteLabel: 'Lawfield Farm', nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c', hotspotOrigin: 'https://login.goromonzi-site.pasofi.mobile.onesa.eu' };
  const pages = await buildPages(site);
  const { pieces } = await buildRelease({ release: '20261221', site });
  for (const script of pieces) {
    assert.ok(script.startsWith('{\n:local hosts [/ip hotspot profile find where dns-name="login.goromonzi-site.pasofi.mobile.onesa.eu"]\n'));
    assert.match(script, /:local cut \[:find \$base "-pasofi-"\]/);
    assert.match(script, /:local target \(\$base \. "-pasofi-20261221"\)/);
    assert.ok(script.indexOf('These pages are already live') < script.indexOf('/file'));
    assert.match(script, /A separate portal override is active/);
    assert.doesNotMatch(script.replaceAll("+'&password=')}", ''), /\/file remove|\/ip firewall|walled-garden|\/radius|login-by=|password=/);
    // G0 (hAP lite) ran out of memory with the Private Relay DNS block: a page
    // release changes page files and the page folder, nothing else.
    assert.doesNotMatch(script, /\/ip dns|mask(-h2)?\.icloud|\/certificate|\/ip service|\/system|\/interface|\/ip hotspot (?!profile )/);
    for (const set of script.match(/^\/ip hotspot profile set [^\n]*/gm) ?? []) assert.equal(set, '/ip hotspot profile set [find name=$profile] html-directory=$target');
    assert.ok(script.endsWith('}\n'));
  }
  const writes = (contents, name) => `:local page ${routerString(contents)}\n:local path ($target . "/${name}")`;

  // G0 crashed on one 23 KB import; each piece stays small and every page is
  // written exactly once, with its own read-back check.
  assert.ok(pieces.length >= 5);
  for (const piece of pieces) assert.ok(Buffer.byteLength(piece) <= 6144, `${Buffer.byteLength(piece)} bytes`);
  const written = pieces.flatMap(piece => [...piece.matchAll(/:local path \(\$target \. "\/([^"]+)"\)/g)].map(match => match[1]));
  assert.deepEqual([...written].sort(), Object.keys(pages).sort());
  for (const [name, contents] of Object.entries(pages)) assert.equal(pieces.filter(piece => piece.includes(writes(contents, name))).length, 1, name);
  for (const piece of pieces.slice(1, -1)) assert.match(piece, /Run part 1 first; nothing changed/);
  for (const piece of pieces.slice(0, -1)) assert.doesNotMatch(piece, /profile set/);
  const last = pieces.at(-1);
  assert.doesNotMatch(last, /:local page /);
  // G0 (32 MB, about 200 files) restarted while the check asked the router once
  // per file, so a check may look up its folders but never loop over lookups.
  for (const piece of [pieces[1], pieces.at(-1)]) {
    assert.equal(piece.match(/\/file find/g).length, 3);
    assert.doesNotMatch(piece, /\/file find\]/);
  }
  for (const check of ['Run the earlier parts first', 'Missing page', 'Missing copied file', 'Incomplete copy of', 'Roll back with']) {
    assert.ok(last.indexOf(check) >= 0 && last.indexOf(check) < last.indexOf('html-directory=$target'), check);
  }
  for (const name of Object.keys(pages)) assert.ok(last.includes(`"${name}"`), name);

  for (const release of ['2026122', '20261221-1', '20261221AB', '../x', '', null]) await assert.rejects(buildRelease({ release, site }), String(release));
  for (const maxBytes of [1000, 3000, 70000, 4096.5]) await assert.rejects(buildRelease({ release: '20261221', site, maxBytes }), String(maxBytes));
  for (const piece of (await buildRelease({ release: '20261221b', site })).pieces) assert.match(piece, /"-pasofi-20261221b"/);
});

test('a release names its site and router, so one site never gets the other site’s pages', async () => {
  const site = { siteLabel: 'Lawfield Farm', nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c' };
  for (const [incomplete, field] of [[undefined, 'siteLabel'], [{}, 'siteLabel'], [{ nasId: site.nasId }, 'siteLabel'], [{ siteLabel: site.siteLabel }, 'nasId'], [{ ...site, nasId: null }, 'nasId']]) {
    await assert.rejects(buildRelease({ release: '20261221', site: incomplete }), new RegExp(`names this router's ${field}`));
  }
  const all = (await buildRelease({ release: '20261221', site })).pieces.join('');
  assert.match(all, /Lawfield Farm/); assert.doesNotMatch(all, /Kuwadzana/);
  const dir = await mkdtemp(join(tmpdir(), 'pasofi-release-site-'));
  try {
    const cli = fileURLToPath(new URL('./build-install.mjs', import.meta.url)), out = join(dir, 'out'), config = join(dir, 'site.json');
    const missing = spawnSync(process.execPath, [cli, '--release', '20261221', out], { encoding: 'utf8' });
    assert.notEqual(missing.status, 0); assert.match(missing.stderr, /OUTPUT_DIRECTORY SITE_CONFIG\.json/);
    await writeFile(config, JSON.stringify({ siteLabel: 'Lawfield Farm' }));
    const unnamed = spawnSync(process.execPath, [cli, '--release', '20261221', out, config], { encoding: 'utf8' });
    assert.notEqual(unnamed.status, 0); assert.match(unnamed.stderr, /nasId/);
    await assert.rejects(stat(out));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('CLI release mode writes private, new installer files and never overwrites them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pasofi-release-'));
  try {
    const config = join(dir, 'site.json'), out = join(dir, 'g0');
    await writeFile(config, JSON.stringify({ siteLabel: 'Lawfield Farm', nasId: '0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c' }));
    const cli = fileURLToPath(new URL('./build-install.mjs', import.meta.url));
    const run = () => spawnSync(process.execPath, [cli, '--release', '20261221', out, config], { encoding: 'utf8' });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const { pieces } = await buildRelease({ release: '20261221', site: JSON.parse(await readFile(config, 'utf8')) });
    const names = pieces.map((_, index) => `pasofi-pages-20261221-part${index + 1}-of-${pieces.length}${index === 0 ? '-copy' : index === 1 ? '-check' : index === pieces.length - 1 ? '-switch' : ''}.rsc`);
    assert.deepEqual((await readdir(out)).sort(), [...names, 'single-pages'].sort());
    // The same pages once more as files: G0 takes them one at a time, never by script.
    const pages = await buildPages(JSON.parse(await readFile(config, 'utf8')));
    assert.deepEqual((await readdir(join(out, 'single-pages'))).sort(), Object.keys(pages).sort());
    for (const [name, page] of Object.entries(pages)) assert.equal(await readFile(join(out, 'single-pages', name), 'utf8'), page, name);
    for (const [index, piece] of pieces.entries()) {
      const name = names[index];
      assert.equal(await readFile(join(out, name), 'utf8'), piece, name);
      assert.equal((await stat(join(out, name))).mode & 0o777, 0o600);
    }
    assert.notEqual(run().status, 0);
    assert.equal(await readFile(join(out, names[0]), 'utf8'), pieces[0]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
