import {randomUUID} from 'node:crypto';

/**
 * The prepaid service as the contract for several phones describes it, in memory: only
 * what the network service can see of it. `mode` is its switch, or `older` for a release
 * from before: that one strips the fields it does not know and names no number.
 */
export function standInLedger({mode='on'}={}) {
 const ledger={mode,bundles:new Map(),grants:[],asked:[],windows:new Map(),sightings:[],limits:[],answer:null};
 const key=/^[0-9a-f]{64}$/,open=customerId=>ledger.grants.filter(one=>one.customerId===customerId&&!one.closed);
 const refuse=(reply,reason,more={})=>reply.code(409).send({error:'refused',reason,...more});
 const allowed=body=>{
  if(ledger.mode==='older'){const {phoneKey,windowKey,take,...known}=body;return known;}
  for(const name of ['phoneKey','windowKey'])if(body[name]!==undefined&&!key.test(body[name]))throw Error(`odd ${name}`);
  return body;
 };
 const grantOf=(one,version)=>({grantId:one.id,generation:one.generation,reservedBytes:'100000',issuedAt:one.issuedAt.toISOString(),deadline:new Date(Date.now()+3_600_000).toISOString(),
  endsAt:'2027-01-05T10:00:00.000Z',...(ledger.mode==='on'?{phones:ledger.bundles.get(one.customerId)}:{}),...(version===2?{contractVersion:2,allowanceType:'metered'}:{})});
 const connect=(body,version)=>{
  const one={id:randomUUID(),generation:randomUUID(),customerId:body.customerId,siteId:body.siteId,nasId:body.nasId,requestKey:body.requestKey,sessionId:body.sessionId,phoneKey:body.phoneKey,windowKey:body.windowKey,issuedAt:new Date()};
  ledger.grants.push(one);return grantOf(one,version);
 };
 // Clean-up looks after a connection whose phone asks again, or whose place somebody wants.
 const own=body=>{const mine=open(body.customerId).find(one=>one.phoneKey===body.phoneKey);if(mine)mine.askedFor=true;return mine;};
 const full=body=>open(body.customerId).length>=ledger.bundles.get(body.customerId);
 ledger.routes=app=>{
  app.addHook('preHandler',async(request,reply)=>{
   if(!request.headers.authorization?.startsWith('Bearer '))return reply.code(401).send({error:'unauthorized'});
   if(ledger.answer){const [status,body]=ledger.answer;ledger.asked.push([request.url,request.body]);return reply.code(status).send(body);}
  });
  for(const version of [1,2])app.post(`/internal/v${version}/radius/grants`,async(request,reply)=>{
   ledger.asked.push([request.url,request.body]);const body=allowed(request.body),same=ledger.grants.find(one=>one.requestKey===body.requestKey&&!one.closed);
   if(same)return grantOf(same,version);
   if(ledger.mode==='on'&&body.phoneKey){
    if(own(body))return refuse(reply,'wait');
    if(full(body))return refuse(reply,'phones',{phones:ledger.bundles.get(body.customerId)});
   }else if(open(body.customerId).length)return reply.code(409).send({error:'session_pending_or_active'});
   return connect(body,version);
  });
  app.post('/internal/v1/radius/rejoin',async(request,reply)=>{
   ledger.asked.push([request.url,request.body]);const body=allowed(request.body),same=ledger.grants.find(one=>one.requestKey===body.requestKey&&!one.closed);
   if(same)return grantOf(same,body.contractVersion);
   if(ledger.mode!=='on'){
    for(const one of open(body.customerId)){one.askedFor=true;return refuse(reply,'wait');}
    return connect(body,body.contractVersion);
   }
   if(own(body))return refuse(reply,'wait');
   if(ledger.windows.has(body.windowKey))return refuse(reply,ledger.windows.get(body.windowKey));
   if(full(body)){
    if(!body.take)return refuse(reply,'phones',{phones:ledger.bundles.get(body.customerId)});
    // The one that came online last.
    open(body.customerId).at(-1).toEnd=true;
   }
   return body.take?refuse(reply,'wait'):connect(body,body.contractVersion);
  });
  app.post('/internal/v1/radius/accounting',async(request,reply)=>{
   const one=ledger.grants.find(grant=>grant.id===request.body.grantId);if(!one)return reply.code(409).send({error:'unknown_grant'});
   if(request.body.kind==='stop')one.closed='stop';return {};
  });
  app.post('/internal/v1/radius/reconcile/pending',async request=>{
   const limit=ledger.mode==='older'?50:request.body?.limit??50;ledger.limits.push(request.body);
   return {grants:ledger.grants.filter(one=>!one.closed&&(one.toEnd||one.askedFor)).slice(0,limit)
    .map(one=>({grantId:one.id,siteId:one.siteId,nasId:one.nasId,generation:one.generation,sessionId:one.sessionId,credentialId:one.requestKey,issuedAt:one.issuedAt.toISOString(),staleOnly:!one.toEnd}))};
  });
  app.post('/internal/v1/radius/reconcile',async request=>{
   const one=ledger.grants.find(grant=>grant.id===request.body.grantId);ledger.sightings.push(request.body);
   if(request.body.absent)one.closed='clean-up';return {};
  });
  app.post('/internal/v1/radius/restart',async()=>({}));
 };
 return ledger;
}
