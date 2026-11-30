import {test} from 'node:test';
import assert from 'node:assert/strict';
import {timeOnlyNetworkReady,timeOnlyNetworkSiteEnabled} from '../dist/time-only-policy.js';
import {advertisedAllowanceContractVersion,timeOnlySalesEnabled} from '../dist/allowances.js';
const site='12345678-1234-4234-8234-123456789abc',other='12345678-1234-4234-8234-123456789abd';
const configured={PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true',PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([site])};

test('v2 advertising requires an explicit qualified rollout even when other time-only gates are enabled',()=>{
 const sales={...configured,PAMOFI_TIME_ONLY_SALES_ENABLED:'true'};
 for(const value of [undefined,'','false','TRUE','1']){
  const env={...sales,PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:value};
  assert.equal(advertisedAllowanceContractVersion(env),1);
  assert.equal(timeOnlySalesEnabled(env),false);
 }
 assert.equal(advertisedAllowanceContractVersion({APP_ENV:'demo',NODE_ENV:'development'}),1);
 assert.equal(advertisedAllowanceContractVersion({PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true'}),2);
 assert.equal(timeOnlySalesEnabled({PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true'}),false);
 assert.equal(timeOnlySalesEnabled({...sales,PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true'}),true);
 assert.equal(timeOnlySalesEnabled({...sales,PAMOFI_ALLOWANCE_CONTRACT_V2_ENABLED:'true',PAMOFI_TIME_ONLY_SALES_ENABLED:'false'}),false);
});

test('time-only issuance defaults off even in demo and requires both explicit settings',()=>{
 for(const env of [{},{APP_ENV:'demo',NODE_ENV:'development'},{PAMOFI_TIME_ONLY_NETWORK_ENABLED:'true'},
  {...configured,PAMOFI_TIME_ONLY_NETWORK_ENABLED:'false'},{...configured,PAMOFI_TIME_ONLY_NETWORK_ENABLED:'TRUE'}]){
  assert.equal(timeOnlyNetworkReady(env),false);assert.equal(timeOnlyNetworkSiteEnabled(site,env),false);
 }
 assert.equal(timeOnlyNetworkReady(configured),true);
});

test('qualification is limited to exact UUID sites, with case-insensitive UUID normalization',()=>{
 assert.equal(timeOnlyNetworkSiteEnabled(site,configured),true);
 assert.equal(timeOnlyNetworkSiteEnabled(site.toUpperCase(),configured),true);
 assert.equal(timeOnlyNetworkSiteEnabled(other,configured),false);
 assert.equal(timeOnlyNetworkSiteEnabled('all',configured),false);
 assert.equal(timeOnlyNetworkSiteEnabled(site,{...configured,PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:JSON.stringify([site.toUpperCase()])}),true);
});

test('malformed, empty and oversized site scope fails closed',()=>{
 for(const raw of ['', 'not-json','null','{}','[]',JSON.stringify([site,12]),JSON.stringify([site,'*']),
  JSON.stringify(Array(257).fill(site)),' '.repeat(16385)]){
  const env={...configured,PAMOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON:raw};
  assert.equal(timeOnlyNetworkReady(env),false,raw.slice(0,50));
  assert.equal(timeOnlyNetworkSiteEnabled(site,env),false,raw.slice(0,50));
 }
});
