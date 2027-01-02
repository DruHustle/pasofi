// The jobs for GitHub, and the one table at the end.
//   node plan.mjs jobs [NAME ...]        prints the jobs as JSON, the longest first; without names all trials. A name may stand there several times
//   node plan.mjs table FOLDER JOBS      prints one line for each job from the result.json files in FOLDER; the exit code is 0 only if all are good
// Without names, "jobs" looks for a line "Trials: NAME NAME ..." in the variable CHOICE, which is the message of the commit that was pushed.
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'; import { join } from 'node:path';
import { names, trials } from './trials/list.mjs';
const [, , what, ...args] = process.argv;
function jobs(wanted) {
  const strange = wanted.filter(n => !names.includes(n)); if (strange.length) { console.error(`unknown: ${strange.join(' ')}. There are: ${names.join(' ')}`); process.exit(2); }
  const count = {}, chosen = wanted.length ? wanted.map(n => trials.find(t => t.name === n)) : trials;
  return chosen.toSorted((a, b) => b.usual - a.usual || b.limit - a.limit).map(t => {
    const n = count[t.name] = (count[t.name] ?? 0) + 1, browsers = t.needs.filter(x => ['chromium', 'webkit'].includes(x)).join(' ');
    return { id: n === 1 ? t.name : `${t.name}-${n}`, trial: t.name, minutes: t.limit + 50 /* machine, images, router, books, logs: these have limits of their own in trial.mjs */, browsers, versions: t.needs.includes('live') ? 'now live' : 'now' };
  });
}
const choice = text => (/^Trials:(.*)$/mi.exec(text)?.[1] ?? '').split(/[\s,]+/).filter(Boolean);
function files(folder) { try { return readdirSync(folder, { recursive: true }).filter(f => f.endsWith('result.json')).map(f => JSON.parse(readFileSync(join(folder, f), 'utf8'))); } catch { return []; } }
function table(folder, list) {
  const results = files(folder), minutes = s => s ? `${(s / 60).toFixed(1)} min` : '-';
  const rows = list.map(j => { const r = results.find(x => x.id === j.id);
    return r ? [j.id, r.verdict, minutes(r.seconds), `${r.good} good, ${r.wrong.length} wrong`, minutes(r.ready) + (r.starts > 1 ? ' (2nd start)' : ''), r.verdict === 'GOOD' ? '' : (r.wrong.join('; ') || r.last).slice(0, 220)] : [j.id, 'NO RESULT', '-', '-', '-', 'the job ended before it could write one, see its log']; });
  const head = ['Trial', 'Result', 'Time', 'Checks', 'Lab ready after', 'What was wrong'], all = [head, ...rows], width = head.map((_, i) => Math.max(...all.map(r => r[i].length)));
  const one = results[0], title = `${rows.filter(r => r[1] === 'GOOD').length} of ${rows.length} trials good.` + (one ? ` Version under test: ${one.now.commit.slice(0, 8)} (code ${one.now.code}). Live version: ${one.live.commit.slice(0, 8)} (code ${one.live.code}).` : '');
  const cell = t => t.replace(/[\\|<>*_`[\]]/g, c => `\\${c}`);
  return { ok: rows.every(r => r[1] === 'GOOD'), text: [title, '', ...[head, width.map(w => '-'.repeat(w)), ...rows].map(r => r.map((c, i) => c.padEnd(width[i])).join('  ').trimEnd())].join('\n'),
    markdown: [title, '', `| ${head.join(' | ')} |`, `|${head.map(() => ' --- |').join('')}`, ...rows.map(r => `| ${r.map(cell).join(' | ')} |`), ''].join('\n') };
}
if (what === 'jobs') console.log(JSON.stringify(jobs(args.length ? args : choice(process.env.CHOICE ?? ''))));
else if (what === 'table') { const t = table(args[0], JSON.parse(args[1])); console.log(t.text); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, t.markdown); process.exitCode = t.ok ? 0 : 1; }
else { console.error('node plan.mjs jobs [NAME ...]  or  node plan.mjs table FOLDER JOBS'); process.exitCode = 2; }
