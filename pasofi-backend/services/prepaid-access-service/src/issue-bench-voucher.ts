// Run only from an authorized prepaid operator session. Never log the bearer code.
import {open} from 'node:fs/promises';
import pg from 'pg';
import {loadDeliveryKeys} from './delivery-crypto.js';
import {issueBenchVoucher} from './vouchers.js';

const [siteId,issueId,output,...extra]=process.argv.slice(2);
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
if(!uuid.test(siteId??'') || !uuid.test(issueId??'') || !output || extra.length)
 throw Error('Expected site UUID, stable issue UUID and new private output path');
const keys=loadDeliveryKeys();
if(!keys || !process.env.DATABASE_URL)throw Error('Prepaid operator environment required');
const file=await open(output,'wx',0o600);
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1});
try {
 const code=await issueBenchVoucher(pool,issueId.toLowerCase(),siteId.toLowerCase(),keys);
 await file.writeFile(code+'\n');
 await file.sync();
} finally {
 await file.close();
 await pool.end();
}
