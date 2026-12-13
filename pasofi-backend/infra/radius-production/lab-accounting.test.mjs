import test from 'node:test';
import assert from 'node:assert/strict';
import {checkAccounting} from './lab-accounting.mjs';

const sent = 'Sent Accounting-Request Id 8\n';
const reply = 'Received Accounting-Response Id 8\n';
const timeout = 'No reply from server for ID 8\n';

test('a single successful acknowledgement may arrive on either stream', () => {
  for (const [stdout, stderr] of [[sent + reply, ''], [sent, reply]]) {
    checkAccounting({code: 0, stdout, stderr}, 'Start');
  }
});

test('a Stop event alone is insufficient and diagnostics omit packet contents', () => {
  assert.throws(() => checkAccounting({code: 0, stdout: reply, stderr: ''}, 'Stop'), /sent=false/);
  for (const [code, stderr] of [[1, timeout], [null, ''], [1, reply], [0, ''], [0, reply + reply],
    [0, reply + timeout], [0, 'debug: Received Accounting-Response'], [0, 'Received Accounting-ResponseBad']]) {
    assert.throws(() => checkAccounting({code, stdout: sent + 'private fixture\n', stderr}, 'Stop', {recorded: 1}),
      error => error.message.includes('Stop expected one acknowledgement') &&
        error.message.includes('recorded=1') && !error.message.includes('private fixture'));
  }
});

test('denials reject replies on either stream and failed launches', () => {
  const options = {denied: true};
  checkAccounting({code: 1, stdout: sent, stderr: timeout}, 'outage', options);
  for (const [code, stdout, stderr] of [[1, sent, reply + timeout], [1, sent + reply, timeout],
    [null, '', ''], [1, '', 'exec failed'], [0, sent, '']]) {
    assert.throws(() => checkAccounting({code, stdout, stderr}, 'outage', options), /expected denial/);
  }
});
