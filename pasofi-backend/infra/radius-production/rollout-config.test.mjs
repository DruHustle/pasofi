import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('../production/',import.meta.url));
const available=spawnSync('docker',['compose','version','--short'],{encoding:'utf8'}).status===0;
test('actual RADIUS Compose merge keeps contract advertising off and scopes explicit rollout inputs',
 {skip:!available&&process.env.CI!=='true'},()=>{
 const env={...process.env,COMPOSE_DISABLE_ENV_FILE:'1',PAMOFI_PUBLIC_HOST:'rollout.example.test',
  PAMOFI_SERVICES_SUBNET:'10.246.0.0/24',PAMOFI_SECRETS_DIR:'/not-mounted/rollout-config',
  PAMOFI_DATABASE_VOLUME:'rollout-not-created',PAMOFI_COMMERCE_ENABLED:'false',
  PAMOFI_AGENT_COMMISSION_BPS:'0',VOUCHER_DELIVERY_ACTIVE_KEY_ID:'synthetic',RADIUS_CREDENTIAL_KEY_VERSION:'1',
  PAMOFI_RADIUS_QUALIFIED:'false',PAMOFI_RADIUS_TUNNEL_IP:'10.77.254.1',PAMOFI_RADIUS_SECRETS_DIR:'/not-mounted/rollout-radius'};
 for(const key of ['COMPOSE_FILE','COMPOSE_PROFILES','COMPOSE_PROJECT_NAME','COMPOSE_ENV_FILES',
  'PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED','PAMOFI_TIME_ONLY_SALES_ENABLED','PAMOFI_TIME_ONLY_NETWORK_ENABLED',
  'PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON','PAMOFI_CUSTOMER_NETWORK_ENABLED'])delete env[key];
 for(const service of ['IDENTITY','PREPAID','NETWORK','NOTIFICATION','ASSISTANT','WEB'])env[`PAMOFI_${service}_IMAGE`]='example.invalid/synthetic:never-pulled';
 const render=(overlay,values=env)=>{
  const result=spawnSync('docker',['compose','-p','rollout-config-read-only','--profile','*','-f','compose.yaml',
   ...(overlay?['-f','../radius-production/compose.yaml']:[]),'config','--format','json'],{cwd,env:values,encoding:'utf8',timeout:15000});
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
 };
 const base=render(false),closed=render(true);
 assert.equal(base.services['prepaid-access'].environment.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED,'false');
 assert.equal(closed.services['prepaid-access'].environment.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED,'false');
 for(const name of ['prepaid-access','network','radius-api']){
  assert.equal(closed.services[name].environment.PAMOFI_TIME_ONLY_NETWORK_ENABLED,'false');
  assert.equal(closed.services[name].environment.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON,'[]');
 }
 const advertised=render(true,{...env,PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true'});
 assert.equal(advertised.services['prepaid-access'].environment.PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED,'true');
 assert.equal(advertised.services['prepaid-access'].environment.PAMOFI_TIME_ONLY_SALES_ENABLED,'false');
 for(const name of ['network','radius-api'])assert.deepEqual(advertised.services[name],closed.services[name]);
 assert.deepEqual(advertised.services.radius,closed.services.radius);
 assert.deepEqual(advertised.services.postgres,closed.services.postgres);
 const sites='["11111111-1111-4111-8111-111111111111"]';
 const scoped=render(true,{...env,PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true',PAMOFI_TIME_ONLY_SALES_ENABLED:'true',
  PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:sites});
 assert.equal(scoped.services['prepaid-access'].environment.PAMOFI_TIME_ONLY_SALES_ENABLED,'true');
 for(const name of ['prepaid-access','network','radius-api']){
  assert.equal(scoped.services[name].environment.PAMOFI_TIME_ONLY_NETWORK_ENABLED,'true');
  assert.equal(scoped.services[name].environment.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON,sites);
 }
});
