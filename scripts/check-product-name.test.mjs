import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const check = fileURLToPath(new URL('./check-product-name.mjs', import.meta.url));

test('flags new names, changed compatibility lines, duplicate references and obsolete exceptions', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'product-name-test-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const write = (name, value) => writeFileSync(join(cwd, name), value);
  const git = (...args) => execFileSync('git', args, { cwd });
  const run = (...args) => spawnSync(process.execPath, [check, ...args], { cwd, encoding: 'utf8' });
  git('init', '-q');
  mkdirSync(join(cwd, 'scripts'));
  const manifest = 'scripts/product-name-exceptions.json';
  write(manifest, '[]');
  write('storage.js', 'read("PAMOFI_TOKEN")\n');
  git('add', '.');
  assert.match(run().stderr, /Unreviewed.*storage.js/);
  const { path, matchesSha256 } = JSON.parse(run('--inventory').stdout);
  write(manifest, JSON.stringify([{ path, matchesSha256, reason: 'Reads existing saved credentials.' }]));
  write('storage.js', 'const version = 2;\nread("PAMOFI_TOKEN")\n');
  assert.equal(run().status, 0);
  write('storage.js', 'read("PAMOFI_TOKEN")\nread("PAMOFI_TOKEN")\n');
  assert.match(run().stderr, /Changed.*storage.js/);
  write('storage.js', 'read("PASOFI_TOKEN")\n');
  assert.match(run().stderr, /obsolete.*storage.js/);
  write(manifest, '[]');
  write('PaMoFi.dat', Buffer.from([0, 1, 2]));
  git('add', '.');
  assert.match(run().stderr, /Unreviewed.*PaMoFi.dat/);
});
