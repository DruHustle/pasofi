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

test('Android packaging reclaims only unused hosted Linux toolchains before building', () => {
  const source = workflow('android-release-package.yml');
  const step = source.match(/      - name: Reclaim unused hosted toolchain space for Android emulator\n([\s\S]*?)(?=\n      - name:)/);
  assert.ok(step);
  assert.match(step[1], /^        if: runner\.environment == 'github-hosted' && runner\.os == 'Linux'$/m);
  assert.match(step[1], /^          sudo rm -rf -- \/usr\/share\/dotnet \/opt\/ghc$/m);
  assert.ok(source.indexOf(step[0]) < source.indexOf('      - name: Install mobile dependencies'));
  assert.ok(source.indexOf('      - name: Report free space before Android emulator startup') < source.indexOf('      - name: Observe the published checkout state in the installed application'));
  assert.match(source, /adb install "\$RUNNER_TEMP\/pasofi-qualification\.apk"/);
  assert.match(source, /python3 "\$GITHUB_WORKSPACE\/pasofi-frontend\/mobile\/scripts\/installed-checkout-status\.py"/);
});
