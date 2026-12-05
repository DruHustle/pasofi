import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = name => readFileSync(new URL('../../.github/workflows/' + name, import.meta.url), 'utf8');
function runnerFor(source, job) {
  const lines = source.split(/\r?\n/);
  const start = lines.indexOf('  ' + job + ':');
  assert.notEqual(start, -1, 'missing job ' + job);
  const body = lines.slice(start + 1);
  const end = body.findIndex(line => /^  [^ ]/.test(line));
  const runners = (end < 0 ? body : body.slice(0, end)).filter(line => /^    runs-on: /.test(line));
  assert.equal(runners.length, 1, 'expected exactly one runner selection');
  return runners[0];
}

test('full product qualification retains isolated hosted Linux', () => {
  assert.equal(runnerFor(workflow('verify.yml'), 'verify'), "    runs-on: ubuntu-latest");
});
test('iOS qualification retains Intel default and explicit Xcode 27 path', () => {
  assert.equal(runnerFor(workflow('mobile.yml'), 'ios'), "    runs-on: ${{ github.event_name == 'workflow_dispatch' && inputs.ios_toolchain == '27.2' && 'xcode-27' || 'macos-26-intel' }}");
});
