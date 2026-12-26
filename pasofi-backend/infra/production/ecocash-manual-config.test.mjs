import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('.',import.meta.url));

test('runtime may record codes and decisions but never the price, order or wallet that was shown',async()=>{
 const policies=JSON.parse(await readFile(new URL('./role-policies.json',import.meta.url),'utf8'));
 const grants=policies['prepaid-access'].ecocash_manual_payments;
 assert.deepEqual(grants.slice(0,2),['SELECT','INSERT']);assert.equal(grants.length,3);
 const columns=/^UPDATE \((.+)\)$/.exec(grants[2])[1].split(', ');
 for(const fixed of ['attempt_id','order_id','amount_minor','currency','wallet_number','wallet_name','created_at'])assert.equal(columns.includes(fixed),false,fixed);
 assert.ok((await readFile(new URL('./apply-grants.mjs',import.meta.url),'utf8')).includes(`ecocash_manual_payments: '${grants[2]}'`),'both grant sources agree');
});

const available=spawnSync('docker',['compose','version','--short'],{encoding:'utf8'}).status===0;
test('EcoCash Send Money overlay stays switched off, needs a complete wallet and opens no network or port',
 {skip:!available&&process.env.CI!=='true'},()=>{
 const env={...process.env,COMPOSE_DISABLE_ENV_FILE:'1',PAMOFI_PUBLIC_HOST:'ecocash-manual.example.test',PAMOFI_SERVICES_SUBNET:'10.246.0.0/24',
  PAMOFI_SECRETS_DIR:'/not-mounted/ecocash-manual-test',PAMOFI_DATABASE_VOLUME:'ecocash-manual-not-created',
  PAMOFI_ROUTER_CONTROL_DIR:'/not-mounted/router-control',PAMOFI_ROUTER_CONTROL_QUALIFIED:'false',
  PAMOFI_COMMERCE_ENABLED:'false',PAMOFI_AGENT_COMMISSION_BPS:'0',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'synthetic',RADIUS_CREDENTIAL_KEY_VERSION:'1'};
 for(const key of ['COMPOSE_FILE','COMPOSE_PROFILES','COMPOSE_PROJECT_NAME','COMPOSE_ENV_FILES',...Object.keys(env).filter(name=>name.startsWith('PAMOFI_PAYMENT')||name.startsWith('PAMOFI_ECOCASH'))])delete env[key];
 for(const service of ['IDENTITY','PREPAID','NETWORK','NOTIFICATION','ASSISTANT','WEB'])env[`PAMOFI_${service}_IMAGE`]='example.invalid/synthetic:never-pulled';
 const wallet={PAMOFI_ECOCASH_MANUAL_NUMBER:'0770000001',PAMOFI_ECOCASH_MANUAL_NAME:'Synthetic Wallet',PAMOFI_ECOCASH_MANUAL_HOURS:'07:00-21:00'};
 const render=(overlay,extra={})=>spawnSync('docker',['compose','-p','ecocash-manual-read-only','--profile','*','-f','compose.yaml',...(overlay?['-f','ecocash-manual.compose.yaml']:[]),'config','--format','json'],{cwd,env:{...env,...extra},encoding:'utf8',timeout:15000});
 const original=render(false),merged=render(true,wallet);assert.equal(original.status,0,original.stderr);assert.equal(merged.status,0,merged.stderr);
 const base=JSON.parse(original.stdout),next=JSON.parse(merged.stdout),prepaid=next.services['prepaid-access'];
 assert.equal(base.services['prepaid-access'].environment.PAMOFI_ECOCASH_MANUAL_ENABLED,undefined,'without the overlay the option does not exist');
 assert.equal(prepaid.environment.PAMOFI_ECOCASH_MANUAL_ENABLED,'false');assert.equal(prepaid.environment.PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON,'[]');
 assert.deepEqual(prepaid.networks,base.services['prepaid-access'].networks);assert.equal(prepaid.ports?.length??0,0);
 for(const [name,service] of Object.entries(next.services))if(name!=='prepaid-access')assert.deepEqual(service,base.services[name],name);
 for(const name of Object.keys(wallet)){
  const missing=render(true,{...wallet,[name]:''});assert.notEqual(missing.status,0,name);assert.match(missing.stderr,new RegExp(name));
 }
});
