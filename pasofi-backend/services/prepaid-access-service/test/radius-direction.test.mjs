import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { customerCounters, registerRadiusInternal } from '../dist/radius-internal.js';

const context = () => ({grantId:randomUUID(),siteId:randomUUID(),nasId:randomUUID(),generation:randomUUID(),sessionId:'direction-lab',kind:'interim'});

test('accounting counters are read in the customer direction from either network release', () => {
  // G0, 21 Dec 2026: an App Store download, bytes-in 588,523 and bytes-out 11,708,394.
  assert.deepEqual(customerCounters({...context(),clientUpload:'588523',clientDownload:'11708394'}),{upload:588523n,download:11708394n});
  // The network service before the fix sent Acct-Output (octets to the customer) as upload.
  assert.deepEqual(customerCounters({...context(),upload:'11708394',download:'588523'}),{upload:588523n,download:11708394n});
});

test('an accounting body carries exactly one counter pair', async () => {
  const saved = process.env.INTERNAL_RADIUS_ENABLED;
  delete process.env.INTERNAL_RADIUS_ENABLED;
  const app = Fastify();
  registerRadiusInternal(app, null, true);
  const post = payload => app.inject({method:'POST',url:'/internal/v1/radius/accounting',payload});
  try {
    for (const counters of [{}, {clientUpload:'1'}, {clientDownload:'1'}, {clientUpload:'1',download:'1'}, {upload:'1',clientDownload:'1'},
      {clientUpload:'1',clientDownload:'1',upload:'1',download:'1'}, {upload:'1'}]) {
      assert.equal((await post({...context(),...counters})).statusCode, 400, JSON.stringify(counters));
    }
    // Valid bodies pass validation and stop at the disabled lab gate.
    for (const counters of [{clientUpload:'1',clientDownload:'2'}, {upload:'2',download:'1'}]) {
      assert.equal((await post({...context(),...counters})).statusCode, 404, JSON.stringify(counters));
    }
  } finally {
    await app.close();
    if (saved === undefined) delete process.env.INTERNAL_RADIUS_ENABLED; else process.env.INTERNAL_RADIUS_ENABLED = saved;
  }
});
