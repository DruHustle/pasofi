import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateSessionKeys, sessionChannel } from '../src/session-namespace.ts';

class Storage {
  values = new Map();
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index] ?? null; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

test('migrates only owned tab records, preserving owners, tokens and existing canonical data', () => {
  const storage = new Storage();
  const names = ['agentCheckout', 'sessionCreationRetry', 'networkRequest.v1', 'orderRetry:a:day',
    'operation:customer:a:purchase-details', 'operation:staff:b:sale'];
  for (const name of names) storage.setItem('pamofi.' + name, 'old-' + name);
  storage.setItem('pasofi.operation:staff:b:sale', '');
  storage.setItem('pamofi.unrelated', 'leave');
  migrateSessionKeys(storage);
  migrateSessionKeys(storage);
  for (const name of names) {
    assert.equal(storage.getItem('pasofi.' + name), name === 'operation:staff:b:sale' ? '' : 'old-' + name);
    assert.equal(storage.getItem('pamofi.' + name), null);
  }
  assert.equal(storage.getItem('pamofi.unrelated'), 'leave');
});

test('a failed write retains the original payment retry key and resumes on retry', () => {
  const storage = new Storage(), old = 'pamofi.operation:customer:a:purchase-details';
  storage.setItem(old, 'pending');
  storage.setItem = () => { throw Error('quota'); };
  assert.throws(() => migrateSessionKeys(storage), /quota/);
  assert.equal(storage.getItem(old), 'pending');
  delete storage.setItem;
  migrateSessionKeys(storage);
  assert.equal(storage.getItem('pasofi.operation:customer:a:purchase-details'), 'pending');
});

test('existing and upgraded tabs each receive one session change', async t => {
  const previous = globalThis.BroadcastChannel;
  const peers = [];
  class Channel extends EventTarget {
    constructor(name) { super(); this.name = name; peers.push(this); }
    postMessage(data) {
      for (const peer of peers) {
        if (peer !== this && peer.name === this.name) peer.dispatchEvent(new MessageEvent('message', { data }));
      }
    }
  }
  globalThis.BroadcastChannel = Channel;
  t.after(() => { globalThis.BroadcastChannel = previous; });
  const old = new Channel('pamofi.session'), sender = sessionChannel('session'), upgraded = sessionChannel('session');
  const first = [], second = [];
  old.addEventListener('message', event => first.push(event.data));
  const stop = upgraded.subscribe(event => second.push(event.data));
  sender.postMessage('signed_out');
  assert.deepEqual(first, ['signed_out']); assert.deepEqual(second, ['signed_out']);
  old.postMessage('recovered');
  assert.deepEqual(second, ['signed_out', 'recovered']);
  const future = new Channel('pasofi.session');
  future.postMessage('signed_out');
  assert.deepEqual(second, ['signed_out', 'recovered', 'signed_out']);
  stop(); old.postMessage('signed_out');
  assert.equal(second.length, 3);
});
