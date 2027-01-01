import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('../production/',import.meta.url));
const radiusDirectory=fileURLToPath(new URL('./',import.meta.url));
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
  'PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON','PAMOFI_CUSTOMER_NETWORK_ENABLED','PASOFI_KNOWN_PHONES','PASOFI_PHONES_PER_BUNDLE'])delete env[key];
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
 // Known phones: off unless chosen, and only the listener that answers the router has the switch.
 assert.equal(closed.services['radius-api'].environment.PASOFI_KNOWN_PHONES,'off');
 const known=render(true,{...env,PASOFI_KNOWN_PHONES:'on'});
 assert.deepEqual(known.services['radius-api'],{...closed.services['radius-api'],environment:{...closed.services['radius-api'].environment,PASOFI_KNOWN_PHONES:'on'}});
 for(const name of ['prepaid-access','network','radius'])assert.deepEqual(known.services[name],closed.services[name]);
 // Several phones per bundle: off unless chosen, and only the ledger has the switch.
 for(const config of [base,closed])assert.equal(config.services['prepaid-access'].environment.PASOFI_PHONES_PER_BUNDLE,'off');
 const phones=render(true,{...env,PASOFI_PHONES_PER_BUNDLE:'on'});
 assert.deepEqual(phones.services,{...closed.services,'prepaid-access':{...closed.services['prepaid-access'],
  environment:{...closed.services['prepaid-access'].environment,PASOFI_PHONES_PER_BUNDLE:'on'}}});
});

test('standalone Site02 requires explicit transport qualification and keeps customer issuance scoped',
 {skip:!available&&process.env.CI!=='true'},()=>{
 const image='example.invalid/synthetic@sha256:'+ 'a'.repeat(64);
 const bind='10.77.254.4',materials='/not-mounted/rollout-site02';
 const env={...process.env,COMPOSE_DISABLE_ENV_FILE:'1',PAMOFI_ROLE_PREFIX:'pamo_lab',
  PAMOFI_SECRETS_DIR:'/not-mounted/rollout-config',PAMOFI_RADIUS_QUALIFIED:'true',
  PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',
  PASOFI_RADIUS_SITE02_NETWORK_IMAGE:image,PASOFI_RADIUS_SITE02_TUNNEL_IP:bind,
  PASOFI_RADIUS_SITE02_MATERIAL_DIR:materials,PASOFI_RADIUS_SITE02_SERVICES_NETWORK:'fixture-services',
  PASOFI_RADIUS_SITE02_DATABASE_NETWORK:'fixture-database'};
 for(const key of ['COMPOSE_FILE','COMPOSE_PROFILES','COMPOSE_PROJECT_NAME','COMPOSE_ENV_FILES',
  'PASOFI_RADIUS_SITE02_QUALIFIED','PASOFI_RADIUS_SITE02_CUSTOMER_NETWORK_ENABLED',
  'PASOFI_RADIUS_SITE02_TIME_ONLY_ENABLED','PASOFI_RADIUS_SITE02_TIME_ONLY_SITE_IDS_JSON','PASOFI_RADIUS_SITE02_KNOWN_PHONES'])delete env[key];
 env.PASOFI_KNOWN_PHONES='on';// The first site's choice does not reach this one.
 const render=(values,profile=['--profile','radius-qualified'])=>{
  const result=spawnSync('docker',['compose','-p','site02-config-read-only','-f','site02.compose.yaml',
   ...profile,'config','--format','json'],{cwd:radiusDirectory,env:values,encoding:'utf8',timeout:15000});
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
 };
 assert.deepEqual(render(env,[]).services,{});
 const closed=render(env);
 assert.deepEqual(Object.keys(closed.services).sort(),['radius-api-site02','radius-site02']);
 const transport=closed.services['radius-site02'],authority=closed.services['radius-api-site02'];
 assert.equal(transport.environment.PAMOFI_RADIUS_QUALIFIED,'false');
 assert.equal(authority.environment.PAMOFI_RADIUS_QUALIFIED,'false');
 assert.equal(authority.environment.PAMOFI_CUSTOMER_NETWORK_ENABLED,'false');
 assert.equal(authority.environment.PAMOFI_TIME_ONLY_NETWORK_ENABLED,'false');
 assert.equal(authority.environment.PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON,'[]');
 assert.equal(authority.environment.PAMOFI_ROLE_PREFIX,'pamo_lab');
 assert.equal(authority.environment.PASOFI_KNOWN_PHONES,'off');
 assert.equal(authority.image,image);
 assert.equal(authority.ports?.length||0,0);
 assert.deepEqual(transport.ports.map(port=>({ip:port.host_ip,target:port.target,published:port.published,protocol:port.protocol})),
  [1812,1813].map(port=>({ip:bind,target:port,published:String(port),protocol:'udp'})));
 assert.equal(transport.environment.PAMOFI_RADIUS_TUNNEL_IP,bind);
 assert.deepEqual(Object.keys(transport.networks).sort(),['radius_ingress','radius_transport']);
 assert.deepEqual(authority.networks.radius_transport.aliases,['radius-api']);
 assert.equal(closed.networks.radius_transport.internal,true);
 assert.notEqual(closed.networks.radius_ingress.internal,true);
 assert.deepEqual(closed.networks.radius_transport.ipam.config.map(item=>item.subnet),['10.245.246.0/28']);
 assert.deepEqual(closed.networks.radius_ingress.ipam.config.map(item=>item.subnet),['10.245.246.16/28']);
 for(const key of ['services','database']){
  assert.equal(closed.networks[key].external,true);
  assert.equal(closed.networks[key].name,`fixture-${key}`);
  assert.equal(authority.networks[key].aliases?.length||0,0);
 }
 assert.deepEqual(transport.volumes.map(mount=>mount.source).sort(),
  [...['default.conf','entrypoint.sh','rest.conf'].map(name=>radiusDirectory+name),`${materials}/clients.conf`].sort());
 assert.deepEqual(authority.volumes.map(mount=>mount.source),[radiusDirectory+'start-authority.mjs']);
 for(const mount of [...transport.volumes,...authority.volumes]){
  assert.equal(mount.type,'bind');
  assert.equal(mount.read_only,true);
  assert.notEqual(mount.bind?.create_host_path,true);
 }
 for(const name of Object.keys(closed.secrets).filter(name=>name.startsWith('radius_'))){
  assert.equal(closed.secrets[name].file,`${materials}/${name}`);
 }
 const qualified=render({...env,PASOFI_RADIUS_SITE02_QUALIFIED:'true'});
 assert.deepEqual(qualified.services['radius-site02'],{
  ...transport,environment:{...transport.environment,PAMOFI_RADIUS_QUALIFIED:'true'},
 });
 assert.deepEqual(qualified.services['radius-api-site02'],{
  ...authority,environment:{...authority.environment,PAMOFI_RADIUS_QUALIFIED:'true'},
 });
 const sites='["22222222-2222-4222-8222-222222222222"]';
 const admitted=render({...env,PASOFI_RADIUS_SITE02_QUALIFIED:'true',PASOFI_RADIUS_SITE02_CUSTOMER_NETWORK_ENABLED:'true',
  PASOFI_RADIUS_SITE02_TIME_ONLY_ENABLED:'true',PASOFI_RADIUS_SITE02_TIME_ONLY_SITE_IDS_JSON:sites});
 assert.deepEqual(admitted.services['radius-site02'],qualified.services['radius-site02']);
 assert.deepEqual(admitted.services['radius-api-site02'],{
  ...authority,environment:{...authority.environment,PAMOFI_RADIUS_QUALIFIED:'true',
   PAMOFI_CUSTOMER_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:sites},
 });
 const known=render({...env,PASOFI_RADIUS_SITE02_KNOWN_PHONES:'learn'});
 assert.deepEqual(known.services['radius-site02'],transport);
 assert.deepEqual(known.services['radius-api-site02'],{...authority,environment:{...authority.environment,PASOFI_KNOWN_PHONES:'learn'}});
});
