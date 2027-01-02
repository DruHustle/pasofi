import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {buildPlan,validatePlan} from './plan.mjs';

export const fixture=()=>({serverEndpoint:'1.1.1.1',port:51821,serverPublicKey:Buffer.alloc(32,1).toString('base64'),routerPublicKey:Buffer.alloc(32,2).toString('base64'),serverTunnelIp:'10.77.254.1',routerTunnelIp:'10.77.254.2',serverInterface:'pfi-site01',routerNetworks:['192.168.0.0/24','192.168.88.0/24'],serverNetworks:['172.20.0.0/16']});
test('outbound site plan confines routes and preserves RADIUS responses behind NAT',()=>{
  const p=fixture(),files=buildPlan(p),router=files['router-service.rsc.review'];
  assert.match(router,/endpoint-address="1\.1\.1\.1" endpoint-port=51821 persistent-keepalive=25s/);
  assert.match(router,/allowed-address=10\.77\.254\.1\/32/);
  assert.match(router,/src-port=1812,1813 connection-state=established,related/);
  assert.match(router,/protocol=tcp dst-port=443/);
  assert.doesNotMatch(router,/dst-port=(?:80,|8291|22)|dst-address=0\.0\.0\.0\/0|masquerade|service set|radius add/);
  assert.equal((router.match(/\/ip route add /g)||[]).length,1);
  assert.match(files['oracle-wireguard.conf.review'],/AllowedIPs = 10\.77\.254\.2\/32/);
  const report=JSON.parse(files['review.json']);assert.equal(report.status,'prepared-only');assert.equal(report.customerDefaultRouteIncluded,false);assert.equal(report.routerInterface,'pamofi-service');assert.equal(report.routerListenPort,p.port);
});
test('the selected PasoFi interface is used consistently for the second site',()=>{
  const files=buildPlan({...fixture(),routerInterface:'pasofi-service'}),router=files['router-service.rsc.review'];
  assert.equal(JSON.parse(files['review.json']).routerInterface,'pasofi-service');
  assert.match(router,/wireguard find where name="pasofi-service"/);
  assert.match(router,/\/ip address add address=10\.77\.254\.2\/32 interface="pasofi-service"/);
  assert.match(router,/\/interface wireguard peers add interface="pasofi-service"/);
  assert.match(router,/\/ip route add dst-address=10\.77\.254\.1\/32 gateway="pasofi-service"/);
  assert.doesNotMatch(router,/(?:in-interface|out-interface|interface|gateway)="pamofi-service"/);
  assert.ok(router.indexOf('Multiple service interfaces exist')<router.indexOf('/ip firewall filter add'));
  assert.match(router,/\/interface find where name="pamofi-service" or name="pasofi-service"/);
  assert.equal(files['oracle-firewall.nft.review'],buildPlan(fixture())['oracle-firewall.nft.review']);
});
test('an independent Oracle listener preserves the router bootstrap local port',()=>{
  const p={...fixture(),port:51822,routerListenPort:51821,routerInterface:'pasofi-service',serverInterface:'pfi-site02'},files=buildPlan(p),router=files['router-service.rsc.review'];
  assert.match(router,/wireguard get \[\/interface wireguard find where name="pasofi-service"\] listen-port\] != 51821/);
  assert.match(router,/wireguard find where listen-port=51821/);
  assert.doesNotMatch(router,/wireguard find where listen-port=51822/);
  assert.match(router,/endpoint-address="1\.1\.1\.1" endpoint-port=51822/);
  assert.match(files['oracle-wireguard.conf.review'],/^ListenPort = 51822$/m);
  assert.match(files['oracle-firewall.nft.review'],/Permit outer UDP 51822 separately/);
  assert.doesNotMatch(files['oracle-firewall.nft.review'],/51821/);
  assert.equal(files['oracle-firewall.nft.review'],buildPlan({...p,routerListenPort:51822})['oracle-firewall.nft.review']);
  const report=JSON.parse(files['review.json']);assert.equal(report.wireguardPort,51822);assert.equal(report.routerListenPort,51821);
});
test('fresh interface preflight and final enablement precede no unguarded forwarding',()=>{
  const text=buildPlan(fixture())['router-service.rsc.review'];
  assert.ok(text.startsWith('{\n')&&text.endsWith('}\n'));
  for(const state of ['peers','/ip address','/ipv6 address','/interface list member','/interface bridge port','/ipv6 route'])assert.ok(text.includes(state));
  assert.match(text, /\/ipv6 address find where interface="pamofi-service" and \(dynamic=no or link-local=no\)/);
  assert.match(text,/disabled\] != true/);assert.match(text,/public-key\] !=/);
  assert.equal((text.match(/action=drop (?:in|out)-interface="pamofi-service" comment="PamoFi site: no customer/g)||[]).length,4); // Each branch renders its own add.
  const additions=text.indexOf('/ip address add');
  assert.ok(text.indexOf('PamoFi site: deny other service input')<additions);
  assert.ok(text.indexOf('PamoFi site: RADIUS replies')<additions);
  assert.ok(text.indexOf('PamoFi site: no inner IPv6 output')<additions);
  assert.ok(text.lastIndexOf('/interface wireguard set')>text.indexOf('/ip route add'));
});
test('Oracle firewall limits traffic before Docker DNAT and after source NAT',()=>{
  const text=buildPlan(fixture())['oracle-firewall.nft.review'];
  assert.match(text,/hook prerouting priority -150/);assert.match(text,/hook postrouting priority 110/);
  assert.match(text,/^create table inet pfi_site01$/m);
  assert.match(text,/incoming iifname != "pfi-site01" ip daddr 10\.77\.254\.1 udp dport \{ 1812, 1813 \} drop/);
  assert.match(text,/ip saddr 10\.77\.254\.2 ip daddr 10\.77\.254\.1 udp dport \{ 1812, 1813 \} accept/);
  assert.match(text,/tcp sport 443 ct state established,related accept/);
  assert.match(text,/udp sport \{ 1812, 1813 \} ct state established,related accept/);
  assert.match(text,/incoming iifname "pfi-site01" drop/);assert.match(text,/outgoing oifname "pfi-site01" drop/);
  assert.doesNotMatch(text,/^flush\b|0\.0\.0\.0\/0|masquerade/m);
});
test('the speed question of the free time passes both guards, and nothing beside it',()=>{
  const p=fixture(),files=buildPlan(p),router=files['router-service.rsc.review'],text=files['oracle-firewall.nft.review'];
  const added=(chain)=>router.split('\n').filter(line=>line.startsWith(':if ([:len [/ip firewall filter')&&line.includes(`chain=${chain} `)).map(line=>line.match(/ add (.*?) place-before/)[1]);
  const question='chain=output action=accept out-interface="pamofi-service" src-address=10.77.254.2/32 dst-address=10.77.254.1/32 protocol=tcp dst-port=8110 comment="PamoFi site: speed question"';
  const answers='chain=input action=accept in-interface="pamofi-service" src-address=10.77.254.1/32 dst-address=10.77.254.2/32 protocol=tcp src-port=8110 connection-state=established,related comment="PamoFi site: speed answers"';
  // Every rule goes to the top of its chain, so the drop must be written first to end up last.
  for(const [chain,rule] of [['output',question],['input',answers]]){
    const rules=added(chain);assert.ok(rules.includes(rule),rules.join('\n'));
    assert.match(rules[0],new RegExp(`action=drop .* deny other service ${chain}`));assert.equal(rules.filter(x=>x.includes('8110')).length,1);
  }
  const rules=text.split('\n').filter(line=>line.startsWith('add rule')&&line.includes('8110'));
  assert.deepEqual(rules,[
    'add rule inet pfi_site01 incoming iifname != "pfi-site01" ip daddr 10.77.254.1 tcp dport 8110 drop',
    'add rule inet pfi_site01 incoming iifname "pfi-site01" ip saddr 10.77.254.2 ip daddr 10.77.254.1 tcp dport 8110 ct state new,established accept',
    'add rule inet pfi_site01 outgoing oifname "pfi-site01" ip saddr 10.77.254.1 ip daddr 10.77.254.2 tcp sport 8110 ct state established,related accept']);
  for(const chain of ['incoming iifname','outgoing oifname'])assert.ok(text.indexOf(rules.at(chain.startsWith('in')?1:2))<text.indexOf(`${chain} "pfi-site01" drop`));
});
test('a guest cannot borrow the router\'s own address through the proxy of the HotSpot',()=>{
  const router=buildPlan(fixture())['router-service.rsc.review'];
  assert.match(router,/chain=pre-hs-input action=reject reject-with=tcp-reset protocol=tcp dst-port=64874 hotspot=auth comment="PamoFi site: no customer use of the HotSpot proxy"/);
});
test('the host guards are pinned to the batches this plan writes',async()=>{
  for(const [site,port,serverTunnelIp,routerTunnelIp] of [['01',51821,'10.77.254.1','10.77.254.2'],['02',51823,'10.77.254.4','10.77.254.5']]){
    const text=buildPlan({...fixture(),port,serverTunnelIp,routerTunnelIp,serverInterface:`pfi-site${site}`})['oracle-firewall.nft.review'];
    const script=await readFile(new URL(`./site${site}-firewall.sh`,import.meta.url),'utf8');
    const printed=spawnSync(process.execPath,[fileURLToPath(new URL('./guard-batch.mjs',import.meta.url)),site],{encoding:'utf8'});assert.equal(printed.status,0,printed.stderr);assert.equal(printed.stdout,text);
    assert.equal(script.match(/^readonly nft_sha256=(\w+)$/m)[1],createHash('sha256').update(text).digest('hex'),`site${site}-firewall.sh`);
    assert.ok(script.includes(`question=(-i "$interface" -s ${routerTunnelIp}/32 -d ${serverTunnelIp}/32 -p tcp --dport 8110 -m comment --comment pamofi-site${site}-speed-question -j ACCEPT)`));
    assert.match(await readFile(new URL(`./zz-pasofi-site${site}-${site==='01'?'speed-question':'transport'}.conf`,import.meta.url),'utf8'),new RegExp(`^ExecStartPost=-/usr/bin/bash /usr/local/lib/pamofi/site${site}-firewall.sh reconcile$`,'m'));
  }
});
test('unsafe keys endpoints networks and injection are rejected before output',()=>{
  for(const update of [
    {privateKey:'secret'},{serverEndpoint:'192.168.0.1'},{serverEndpoint:'100.64.0.1'},{serverEndpoint:'example.test'},
    {serverEndpoint:'x"; /system reset-configuration'},{serverEndpoint:'https://example.com'},
    {serverPublicKey:Buffer.alloc(32).toString('base64')},{routerPublicKey:fixture().serverPublicKey},
    {serverTunnelIp:'10.77.254.2'},{routerTunnelIp:'192.168.88.2'},{serverNetworks:['10.0.0.0/8']},
    {routerNetworks:[]},{serverNetworks:[]},{serverInterface:'eth0'},{serverInterface:'pfi-x;reboot'},
    {serverInterface:'pfi-name-too-long-12'},{port:443},{port:65536},
    ...['bridge','ether1','pasofi-service"; /system reboot','pasofi-service\n','',null,23].map(routerInterface=>({routerInterface})),
    ...[0,443,65536,51821.5,'51821',null,'51821; /system reboot'].map(routerListenPort=>({routerListenPort})),
  ])assert.throws(()=>validatePlan({...fixture(),...update}),JSON.stringify(update));
});
test('CLI writes private exclusive outputs and refuses overwriting',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pamofi-site-plan-'));
  try{
    const source=join(dir,'plan.json'),target=join(dir,'out');await writeFile(source,JSON.stringify(fixture()));
    const script=fileURLToPath(new URL('./plan.mjs',import.meta.url));
    const first=spawnSync(process.execPath,[script,source,target],{encoding:'utf8'});assert.equal(first.status,0,first.stderr);
    assert.equal((await stat(target)).mode&0o777,0o700);
    for(const name of Object.keys(buildPlan(fixture())))assert.equal((await stat(join(target,name))).mode&0o777,0o600);
    const before=await readFile(join(target,'review.json'),'utf8');
    assert.notEqual(spawnSync(process.execPath,[script,source,target],{encoding:'utf8'}).status,0);
    assert.equal(await readFile(join(target,'review.json'),'utf8'),before);
  }finally{await rm(dir,{recursive:true,force:true});}
});
