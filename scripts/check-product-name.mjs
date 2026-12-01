import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { resolve } from 'node:path';

const formerName = 'pamofi';
const inventory = process.argv[2] === '--inventory';
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trimEnd();
const manifest = 'scripts/product-name-exceptions.json';

function gitPaths(args, allowNoMatches = false) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean);
  } catch (error) {
    if (allowNoMatches && error.status === 1) return [];
    throw error;
  }
}

function containsFormerName(value) {
  return value.toLowerCase().includes(formerName);
}

const tracked = gitPaths(['ls-files', '-z']);
const textHits = new Set(gitPaths(['grep', '-Iliz', '-e', formerName, '--'], true));
const hits = new Map();
for (const path of tracked) {
  if (path === manifest) continue;
  const evidence = [];
  if (containsFormerName(path)) evidence.push('filename');
  if (textHits.has(path)) {
    const file = resolve(root, path);
    const text = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (containsFormerName(line)) evidence.push('line ' + line);
    }
  }
  if (evidence.length) {
    const matchesSha256 = createHash('sha256').update(evidence.join('\n')).digest('hex');
    hits.set(path, { matchesSha256, entries: evidence.length });
  }
}

if (inventory) {
  for (const [path, { matchesSha256, entries }] of hits) {
    console.log(JSON.stringify({ path, matchesSha256, entries }));
  }
} else {
  const approvals = JSON.parse(readFileSync(resolve(root, manifest), 'utf8'));
  const approved = new Set();
  for (const { path, matchesSha256, reason } of approvals) {
    if (!path || approved.has(path) || !/^[0-9a-f]{64}$/.test(matchesSha256) || !reason?.trim()) {
      throw new Error('Each product-name exception needs one exact path, fingerprint and reason.');
    }
    approved.add(path);
    if (!hits.has(path)) {
      console.error('Remove obsolete product-name exception:', path);
      process.exitCode = 1;
    } else if (hits.get(path).matchesSha256 !== matchesSha256) {
      console.error('Changed former-name references:', path);
      process.exitCode = 1;
    }
  }
  for (const path of hits.keys()) {
    if (!approved.has(path)) {
      console.error('Unreviewed former-name reference:', path);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) console.log('Verified PasoFi naming and %d documented exceptions.', approved.size);
}
