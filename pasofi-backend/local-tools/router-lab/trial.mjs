// Runs one trial with everything around it: a fresh lab, the trial with its time limit, the books, the logs, one result.
//   node trial.mjs NAME      the names are in trials/list.txt. The exit code is 0 only if the trial and the books are good
//   KEEP=1 node trial.mjs NAME      leaves the lab running afterwards
// Everything goes to results/NAME: result.json, the output of every step, the logs of all parts, pictures. People and keys in there are made up for this run.
// The addresses that PasoFi's router scripts name are replaced by words, in the files and on the screen.
import { spawn, spawnSync } from 'node:child_process'; import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { createInterface } from 'node:readline';
import { gatewayAddress, lab, project, results, sites, tunnelAddresses } from './tools/config.mjs'; import { names, trials } from './trials/list.mjs';
const trial = trials.find(t => t.name === process.argv[2]), env = { ...process.env, LAB_RESULTS: '' };
if (!trial) { console.error(`node trial.mjs NAME      There are: ${names.join(' ')}`); process.exit(2); }
const docker = (...a) => { const r = spawnSync('docker', a, { encoding: 'utf8', maxBuffer: 1 << 28 }); return (r.stdout ?? '') + (r.stderr ?? ''); };
const containers = () => docker('ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Names}}').split('\n').filter(Boolean);
if (containers().length) { console.error('The lab is in use. Nothing was changed. Stop it first: ./lab stop people'); process.exit(2); }
const out = env.LAB_RESULTS = join(results, trial.name); rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
const hidden = [[lab, 'LAB'], [gatewayAddress(), 'GATEWAY'], ...tunnelAddresses().map(a => [a, 'TUNNEL'])], clean = text => hidden.reduce((t, [a, b]) => t.replaceAll(a, b), text);
const say = text => console.log(`${new Date().toISOString().slice(11, 19)} ---- ${text}`);
let child = null; // the step that runs now, in a process group of its own
const end = (signal, step = child) => { try { if (step) process.kill(-step.pid, signal); } catch { /* it has just ended */ } };
// Runs one step, shows and keeps its output, and stops it after so many minutes.
function step(name, minutes, command) {
  say(`${name}, at most ${minutes} minutes`);
  return new Promise(done => {
    const start = Date.now(), lines = [], file = createWriteStream(join(out, `${name}.txt`), { flags: 'a' }); let stopped = false;
    const mine = child = spawn(command[0], command.slice(1), { cwd: lab, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = line => { const l = clean(line); lines.push(l); console.log(l); file.write(l + '\n'); };
    for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', take);
    const limit = setTimeout(() => { stopped = true; take(`STOPPED: it took longer than ${minutes} minutes`); end('SIGTERM', mine); setTimeout(end, 8000, 'SIGKILL', mine).unref(); }, minutes * 60000);
    child.on('error', e => take(String(e)));
    child.on('exit', () => setTimeout(end, 10000, 'SIGKILL', mine).unref()); // whatever it has left behind in its group, never the next step
    child.on('close', (code, signal) => { if (signal && !stopped) take(`STOPPED: ended by ${signal}`); clearTimeout(limit); child = null; file.end(); done({ code, stopped, lines, text: lines.join('\n'), seconds: Math.round((Date.now() - start) / 1000) }); });
  });
}
const tool = (...a) => [process.execPath, join(lab, 'lab.mjs'), ...a], passed = r => r.code === 0 && /ALL AS EXPECTED/.test(r.text) && !/(^|[^A-Z])WRONG |THE TRIAL STOPPED/m.test(r.text);
const version = v => ({ commit: readFileSync(join(lab, 'src', v, '.commit'), 'utf8').trim(), code: readFileSync(join(lab, 'src', v, '.code'), 'utf8').trim() });
const result = { id: process.env.TRIAL_ID || trial.name /* the name of its job, if the same trial runs several times */, trial: trial.name, verdict: 'NO RESULT', seconds: 0, good: 0, wrong: [], last: '', ready: 0, starts: 0, kvm: existsSync('/dev/kvm'), now: version('now'), live: version('live') };
const write = () => writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 1) + '\n');
function logs() {
  say('keeping the logs'); const keep = (name, text) => writeFileSync(join(out, name), clean(text)); mkdirSync(join(out, 'logs'), { recursive: true });
  for (const c of containers()) keep(`logs/${c.replace(`${project}-`, '').replace(/-1$/, '')}.log`, docker('logs', '--timestamps', '--tail', '5000', c));
  for (const [key, s] of Object.entries(sites)) if (docker('inspect', '-f', '{{.State.Running}}', s.container).trim() === 'true') {
    keep(`logs/${key}-router.log`, docker('exec', s.container, 'sh', '-c', '. /lab/router/lib.sh; hslog 5000')); keep(`logs/${key}-radius-packets.jsonl`, docker('exec', s.container, 'cat', '/run/radius.log'));
    keep(`logs/${key}-machine.log`, docker('exec', s.container, 'sh', '-c', 'for f in /run/setup.log /run/qemu.log /run/serial.log /run/relay.log /run/web.log /run/ft/log /run/mon.log; do [ ! -s $f ] || { echo "== $f"; tail -n 2000 $f; }; done'));
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { end('SIGKILL'); result.verdict = 'CANCELLED'; write(); process.exit(130); });
async function everything() {
  const before = Date.now(), notReady = (what, r) => { result.verdict = 'LAB NOT READY'; result.last = `${what}: ${r.lines.filter(l => l.trim()).at(-1) ?? 'no words'}`; };
  // The lab itself is not what is tried here: it may start a second time from nothing, and the result says so.
  let r; for (const attempt of [1, 2]) { result.starts = attempt; r = await step('start', 9, tool('start', 'now')); if (r.code === 0 && /READY/.test(r.text)) break; logs(); await step('stop', 3, tool('stop', 'all')); }
  if (r.code !== 0 || !/READY/.test(r.text)) return notReady('start', r);
  if (trial.needs.includes('site2')) { r = await step('site2', 9, tool('site2', 'start')); if (r.code !== 0) return notReady('second router', r); }
  r = await step('prepare', 4, [process.execPath, 'trials/cases.mjs', 'prepare', '1']); if (!passed(r)) return notReady('prepare', r);
  result.ready = Math.round((Date.now() - before) / 1000);
  r = await step('trial', trial.limit, trial.command); const marks = re => r.lines.map(l => re.exec(l)?.[1]).filter(Boolean);
  Object.assign(result, { seconds: r.seconds, good: marks(/^\S+ +(?:\d+\.\ds +)?(ok) /).length, wrong: marks(/^\S+ +(?:\d+\.\ds +)?WRONG (.*)/).map(l => l.slice(0, 300)), last: (r.lines.filter(l => l.trim()).at(-1) ?? '').slice(0, 300) });
  result.verdict = r.stopped ? 'STOPPED AT LIMIT' : passed(r) ? 'GOOD' : 'NOT PASSED'; write();
  const books = await step('books', 5, [process.execPath, 'trials/cases.mjs', 'books', '1']); if (!passed(books)) { result.books = 'wrong'; if (result.verdict === 'GOOD') { result.verdict = 'BOOKS WRONG'; result.last = (books.lines.find(l => /WRONG|STOPPED/.test(l)) ?? books.lines.at(-1) ?? '').slice(0, 300); } }
}
write(); try { await everything(); logs(); } catch (e) { result.verdict = 'NO RESULT'; result.last = clean(String(e.stack ?? e)).slice(0, 300); } write();
if (!process.env.KEEP && containers().length) await step('stop', 3, tool('stop', 'people'));
say(`${result.trial}: ${result.verdict}, ${result.good} checks good, ${result.wrong.length} wrong, ${Math.round(result.seconds / 6) / 10} minutes. ${result.last}`);
process.exit(result.verdict === 'GOOD' ? 0 : 1);
