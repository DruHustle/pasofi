import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { SignJWT, exportJWK, jwtVerify } from 'jose';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
import { nativeCustomerClient } from '../dist/onesa-staff.js';

test('managed PasoFi preserves customer and operator bindings, audience, MFA and outage expiry', {
  skip: !process.env.PAMOFI_TEST_DATABASE_URL,
}, async t => {
  const issuer = 'https://auth.onesa.eu/', legacy = 'https://portal.example.invalid/api/v1/identity';
  const audience = 'https://api.pasofi.mobile.onesa.eu', origin = 'https://pasofi.example.invalid';
  const clientId = 'pasofi_isolated_client';
  const stable = randomUUID(), customer = randomUUID(), operator = randomUUID(), providerSubject = 'auth0|' + randomUUID();
  const site = randomUUID(), now = () => Math.floor(Date.now() / 1000);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...await exportJWK(publicKey), alg: 'RS256', use: 'sig', kid: 'one' }] };
  Object.assign(process.env, {
    APP_ENV:'demo',NODE_ENV:'development',PUBLIC_ORIGIN:origin,DATABASE_URL:process.env.PAMOFI_TEST_DATABASE_URL,
    STAFF_MFA_ENCRYPTION_KEY:randomBytes(32).toString('hex'),PASOFI_ONESA_MODE:'managed',PASOFI_ONESA_ISSUER:issuer,
    PASOFI_ONESA_RECORD_ISSUER:legacy,PASOFI_ONESA_CLIENT_ID:clientId,PASOFI_ONESA_CLIENT_SECRET:randomBytes(48).toString('hex'),
    PASOFI_ONESA_IOS_CLIENT_ID:'pasofi_synthetic_ios',PASOFI_ONESA_ANDROID_CLIENT_ID:'pasofi_synthetic_android',
    PASOFI_ONESA_REDIRECT_URI:origin+'/onesa-callback.html',PASOFI_ONESA_AUDIENCE:audience,PASOFI_ONESA_PUBLIC_JWKS:JSON.stringify(jwks),
    PASOFI_ONESA_SESSION_RENEWAL:'true',
    INTERNAL_IDENTITY_SECRET:'test_only_managed_internal_identity_secret_123456789',
  });
  const db = new pg.Pool({ connectionString:process.env.PAMOFI_TEST_DATABASE_URL });
  t.after(()=>db.end());
  await db.query('INSERT INTO customers(id) VALUES($1)',[customer]);
  await db.query('INSERT INTO customer_onesa_identities(issuer,subject,customer_id) VALUES($1,$2,$3)',[legacy,stable,customer]);
  await db.query("INSERT INTO staff_users(id,email,display_name,password_hash,status,role,site_ids) VALUES($1,$2,'Operator','disabled','approved','agent',$3)",
    [operator,operator+'@example.invalid',[site]]);
  await db.query('INSERT INTO staff_onesa_bindings(issuer,subject,staff_id) VALUES($1,$2,$3)',[legacy,stable,operator]);
  let app = buildApp(), outage = false, role = 'customer', extraRoles = [], globalRoles = [], products = ['pasofi'], aud = audience, factor = now(), query, lifetime = 300;
  let accessSubject = providerSubject, accountId=stable;
  let offerRefresh=false, refreshCalls=0, rejectRefresh=false, rotateRefresh=true, codeExchanges=0;
  let personEmail, administrationWrites = 0;
  const profileEmail = 'customer@example.invalid';
  let profile = {sub:providerSubject,email:profileEmail,email_verified:true};
  let userInfoRequests = 0, foreignUserInfoRequests = 0, userInfoUnavailable = false, duringUserInfo;
  let userInfoEndpoint = issuer+'userinfo', refreshedAccessHash;
  const profileAccessHashes = [];
  const refreshTokens=new Map();
  t.after(()=>app.close());
  const ns = 'https://onesa.eu/claims/';
  const order = randomUUID();
  let prepaid;
  if (process.env.PAMOFI_TEST_PREPAID_DATABASE_URL) {
    const ledger = new pg.Pool({connectionString:process.env.PAMOFI_TEST_PREPAID_DATABASE_URL});
    await ledger.query(`INSERT INTO purchase_orders (id,customer_id,idempotency_key,bundle_id,price_minor,currency,byte_limit,validity_seconds,status,quote_expires_at)
      VALUES ($1,$2,$3,'flex',100,'USD',1048576,86400,'payment_confirmed',now()-interval '1 day')`, [order,customer,randomUUID()]);
    await ledger.end();
    const {buildApp:buildPrepaid} = await import('../../prepaid-access-service/dist/app.js');
    const identityDatabase = process.env.DATABASE_URL;
    process.env.DATABASE_URL = process.env.PAMOFI_TEST_PREPAID_DATABASE_URL;
    prepaid = buildPrepaid();
    await prepaid.ready();
    process.env.DATABASE_URL = identityDatabase;
    process.env.IDENTITY_URL = 'http://127.0.0.1:19090';
    process.env.INTERNAL_IDENTITY_SECRET = randomBytes(32).toString('hex');
    t.after(()=>prepaid.close());
  }
  t.mock.method(globalThis,'fetch', async (url,init)=>{
    if (String(url) === 'http://127.0.0.1:19090/internal/v1/session') {
      const response = await app.inject({method:'GET',url:'/internal/v1/session',headers:init.headers});
      return new Response(response.body,{status:response.statusCode,headers:{'content-type':'application/json'}});
    }
    if(outage) throw Error('isolated issuer unavailable');
    if (String(url) === 'https://account.onesa.eu/internal/pasofi/staff-administration') {
      assert.equal(init.redirect, 'error');
      const { payload } = await jwtVerify(init.headers.Authorization.slice(7), publicKey, { issuer, audience });
      assert.deepEqual(payload[ns+'roles'], ['admin']);
      assert.equal(payload[ns+'user_id'], stable);
      if (init.method === 'GET') return Response.json({ requests: [] });
      administrationWrites++;
      assert.deepEqual(JSON.parse(init.body), { action: 'invite', email: 'new-seller@example.invalid' });
      return Response.json({ invitationUrl: 'https://account.onesa.eu/register?invite=fixture' }, { status: 201 });
    }
    if(String(url)===issuer+'.well-known/openid-configuration') return Response.json({
      issuer,authorization_endpoint:issuer+'authorize',token_endpoint:issuer+'oauth/token',jwks_uri:issuer+'keys',
      userinfo_endpoint:userInfoEndpoint,
      response_types_supported:['code'],subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256'],
    });
    if(String(url)===issuer+'keys') return Response.json(jwks);
    if(String(url)==='https://other.example.invalid/userinfo') {
      foreignUserInfoRequests++;
      return Response.json(profile);
    }
    if(String(url)===issuer+'userinfo') {
      userInfoRequests++;
      assert.equal(init.redirect,'error');
      assert.ok(init.signal instanceof AbortSignal,'profile requests retain the bounded OIDC timeout');
      const authorization = new Headers(init.headers).get('authorization');
      assert.ok(authorization?.startsWith('Bearer '));
      const access = authorization.slice(7);
      const {payload} = await jwtVerify(access,publicKey,{issuer,audience});
      assert.equal(payload.sub,providerSubject);
      profileAccessHashes.push(createHash('sha256').update(access).digest('hex'));
      if (duringUserInfo) { const operation = duringUserInfo; duringUserInfo = undefined; await operation(); }
      return userInfoUnavailable ? Response.json({error:'unavailable'},{status:503}) : Response.json(profile);
    }
    assert.equal(String(url),issuer+'oauth/token');
    const form=new URLSearchParams(init.body);
    const sign=(claims,target,subject,ttl)=>new SignJWT(claims).setIssuer(issuer).setAudience(target).setSubject(subject)
      .setProtectedHeader({alg:'RS256',kid:'one'}).setIssuedAt(now()).setExpirationTime(now()+ttl).sign(privateKey);
    if(form.get('grant_type')==='refresh_token'){
      refreshCalls++;
      const used=form.get('refresh_token'), saved=refreshTokens.get(used);
      if(!saved||rejectRefresh)return Response.json({error:'invalid_grant'},{status:400});
      refreshTokens.delete(used);
      const rotated=rotateRefresh ? randomUUID() : used;refreshTokens.set(rotated,saved);
      const access = await sign(saved,audience,providerSubject,300);
      refreshedAccessHash = createHash('sha256').update(access).digest('hex');
      return Response.json({token_type:'Bearer',access_token:access,refresh_token:rotated});
    }
    codeExchanges++;
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),query.get('code_challenge'));
    const claims={azp:clientId,[ns+'user_id']:accountId,[ns+'products']:products,[ns+'roles']:[role,...extraRoles],onesa_roles:globalRoles};
    const refresh = offerRefresh ? randomUUID() : undefined;
    if(refresh)refreshTokens.set(refresh,claims);
    return Response.json({token_type:'Bearer',access_token:await sign({
      ...claims,[ns+'mfa_time']:factor,
    },aud,accessSubject,lifetime),id_token:await sign({nonce:query.get('nonce'),auth_time:now(),...(personEmail ? { email: personEmail, email_verified: true } : {})},clientId,providerSubject,300),refresh_token:refresh});
  });
  const request=(method,path,payload,cookie)=>app.inject({method,url:'/v1/'+path,headers:{origin,...(cookie?{cookie}:{})},...(payload?{payload}:{})});
  const cookie=(response,part)=>{ const c=response.cookies.find(c=>c.name.endsWith(part)); return c.name+'='+c.value; };
  async function login(staff=false, signup=false) {
    const prefix=staff?'staff/onesa/':'onesa/';
    const start=await request('POST',prefix+'start',staff ? {} : {returnTo:'/#history', ...(signup ? {signup:true} : {})});
    assert.equal(start.statusCode,200,start.body);
    query=new URL(start.json().authorizationUrl).searchParams;
    assert.equal(query.get('audience'),audience); assert.equal(query.get('code_challenge_method'),'S256');
    assert.equal(query.get('screen_hint'),signup ? 'signup' : null);
    // A customer sign-in never reuses a provider session silently.
    if(!staff) assert.equal(query.get('prompt'),'login');
    assert.equal(query.get('acr_values'), staff
      ? 'http://schemas.openid.net/pape/policies/2007/06/multi-factor'
      : 'urn:onesa:authentication:pasofi-customer');
    if(staff) {
      assert.equal(query.get('max_age'),'300','the password authentication freshness limit remains five minutes');
      assert.equal(start.json().expiresIn,900);
      assert.equal(start.cookies.find(c=>c.name.endsWith('onesa_flow')).maxAge,900);
      const window = await db.query('SELECT extract(epoch FROM max(expires_at)-now())::int AS remaining FROM staff_onesa_flows');
      assert.ok(window.rows[0].remaining > 840, 'the server still accepts a callback after five minutes');
    } else {
      // One sign-in also covers creating an account and confirming its email.
      assert.equal(start.json().expiresIn,900);
      assert.equal(start.cookies.find(c=>c.name.endsWith('onesa_customer_flow')).maxAge,900);
      const window = await db.query('SELECT extract(epoch FROM max(expires_at)-now())::int AS remaining FROM customer_onesa_flows');
      assert.ok(window.rows[0].remaining > 840, 'a customer callback is still accepted after five minutes');
    }
    return request('POST',prefix+'complete',{code:'synthetic',state:query.get('state')},cookie(start,staff?'onesa_flow':'onesa_customer_flow'));
  }
  const nativeToken = (azp) => new SignJWT({azp,[ns+'user_id']:accountId,[ns+'products']:products,[ns+'roles']:[role,...extraRoles],onesa_roles:globalRoles,[ns+'mfa_time']:factor})
    .setIssuer(issuer).setAudience(audience).setSubject(providerSubject).setProtectedHeader({alg:'RS256',kid:'one'}).setIssuedAt(now()).setExpirationTime(now()+300).sign(privateKey);
  assert.equal((await request('POST','onesa/start',{signup:true})).statusCode,403);
  process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
  assert.equal((await request('GET','onesa/availability')).json().signup,true);
  // Signing up may keep a guest's purchases, but only those of a guest this browser really holds.
  const signupWithoutGuest = await request('POST','onesa/start',{signup:true,claimGuest:true});
  assert.equal(signupWithoutGuest.statusCode,409,signupWithoutGuest.body);
  assert.deepEqual(signupWithoutGuest.json(),{error:'guest_session_changed'});
  assert.equal(signupWithoutGuest.cookies.length,0,'no flow starts without the guest it should keep');
  const signedUp = await login(false,true);
  assert.equal(signedUp.statusCode,200,signedUp.body);
  assert.equal(signedUp.json().returnTo,'/#history');
  assert.equal(signedUp.json().customerId,customer);
  const internalToken=await new SignJWT({scope:'identity:resolve'}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(process.env.INTERNAL_IDENTITY_SECRET));
  const internalSession=await app.inject({url:'/internal/v1/session',headers:{cookie:cookie(signedUp,'demo_session'),authorization:`Bearer ${internalToken}`}});
  assert.equal(internalSession.statusCode,200,internalSession.body);
  assert.deepEqual(internalSession.json(),{customerId:customer,guest:false});
  assert.equal(userInfoRequests,0,'authorization and internal session resolution do not request profile metadata');
  await t.test('public member sessions expose only verified email for the authenticated provider subject', async () => {
    const signedUpCookie = cookie(signedUp,'demo_session');
    const session = await request('GET','session',undefined,signedUpCookie);
    assert.equal(session.statusCode,200,session.body);
    assert.equal(session.headers['cache-control'],'no-store');
    assert.deepEqual(session.json(),{customerId:customer,guest:false,email:profileEmail});
    assert.equal(userInfoRequests,1,'one session read makes one optional profile request');
    const validProfile = profile;
    for (const changed of [
      {sub:'auth0|another-account'}, {sub:stable}, {email_verified:false}, {email_verified:'true'},
      {email:undefined}, {email:''}, {email:' '}, {email:'missing-address'},
      {email:'two@@example.invalid'}, {email:'display name@example.invalid'},
      {email:'bad\u0000address@example.invalid'}, {email:'a'.repeat(255)+'@example.invalid'},
    ]) {
      profile = {...validProfile,...changed};
      const hidden = await request('GET','session',undefined,signedUpCookie);
      assert.equal(hidden.statusCode,200,hidden.body);
      assert.deepEqual(hidden.json(),{customerId:customer,guest:false});
    }
    profile = {...validProfile,email:'  updated@example.invalid  '};
    assert.deepEqual((await request('GET','session',undefined,signedUpCookie)).json(),
      {customerId:customer,guest:false,email:'updated@example.invalid'},'email changes do not change the account binding');
    profile = validProfile;
    userInfoUnavailable = true;
    assert.deepEqual((await request('GET','session',undefined,signedUpCookie)).json(),{customerId:customer,guest:false});
    userInfoUnavailable = false;
    const callsBeforeInternal = userInfoRequests;
    assert.deepEqual((await app.inject({url:'/internal/v1/session',headers:{cookie:signedUpCookie,authorization:`Bearer ${internalToken}`}})).json(),
      {customerId:customer,guest:false});
    assert.equal(userInfoRequests,callsBeforeInternal);
    userInfoEndpoint = 'https://other.example.invalid/userinfo';
    await app.close(); app = buildApp();
    assert.deepEqual((await request('GET','session',undefined,signedUpCookie)).json(),{customerId:customer,guest:false});
    assert.equal(userInfoRequests,callsBeforeInternal,'an untrusted profile endpoint receives no bearer credential');
    assert.equal(foreignUserInfoRequests,0);
    userInfoEndpoint = issuer+'userinfo';
    await app.close(); app = buildApp();
    const signedUpHash = createHash('sha256').update(signedUpCookie.split('=')[1]).digest();
    const anotherCustomer = randomUUID();
    await db.query('INSERT INTO customers(id) VALUES($1)',[anotherCustomer]);
    duringUserInfo = () => db.query('UPDATE customer_onesa_sessions SET customer_id=$2 WHERE token_hash=$1',[signedUpHash,anotherCustomer]);
    const reassigned = await request('GET','session',undefined,signedUpCookie);
    assert.equal(reassigned.statusCode,401,reassigned.body);
    assert.deepEqual(reassigned.json(),{error:'onesa_sign_in_required'},'an owner change during lookup cannot release the previous account email');
    await db.query('UPDATE customer_onesa_sessions SET customer_id=$2 WHERE token_hash=$1',[signedUpHash,customer]);
    duringUserInfo = () => db.query('UPDATE customer_onesa_sessions SET revoked_at=now() WHERE token_hash=$1',
      [signedUpHash]);
    const revoked = await request('GET','session',undefined,signedUpCookie);
    assert.equal(revoked.statusCode,401,revoked.body);
    assert.deepEqual(revoked.json(),{error:'onesa_sign_in_required'},'logout during profile lookup cannot release account metadata');
  });
  delete process.env.PASOFI_ONESA_DIRECT_SIGNUP;

  process.env.PASOFI_ONESA_NATIVE_CLIENT_ID = 'pasofi_shared_native';
  assert.equal(nativeCustomerClient('ios',clientId),null);
  process.env.PASOFI_ONESA_VERIFIED_NATIVE_CALLBACK = 'true';
  assert.equal(nativeCustomerClient('ios',clientId),'pasofi_shared_native');
  assert.equal(nativeCustomerClient('android',clientId),'pasofi_shared_native');
  assert.equal(nativeCustomerClient('android','pasofi_shared_native'),null);
  delete process.env.PASOFI_ONESA_NATIVE_CLIENT_ID;
  delete process.env.PASOFI_ONESA_VERIFIED_NATIVE_CALLBACK;
  for(const platform of ['ios','android']) {
    const token=await nativeToken(platform==='ios'?'pasofi_synthetic_ios':'pasofi_synthetic_android');
    const native=await request('POST','onesa/native-session',{platform,accessToken:token});
    assert.equal(native.statusCode,200,native.body); assert.equal(native.json().customerId,customer);
    const saved=cookie(native,'demo_session');
    assert.deepEqual((await request('GET','session',undefined,saved)).json(),{customerId:customer,guest:false,email:profileEmail});
    assert.equal((await request('GET','staff/session',undefined,saved)).statusCode,401);
    if (prepaid) {
      const history = await prepaid.inject({method:'GET',url:'/v1/orders',headers:{cookie:saved}});
      assert.equal(history.statusCode,200,history.body);
      assert.equal(history.json().customerId,customer);
      assert.deepEqual(history.json().orders.map(item=>[item.id,item.status]),[[order,'payment_confirmed']]);
    }
    assert.equal((await request('POST','onesa/native-session',{platform,accessToken:token},saved)).statusCode,409);
    assert.equal((await request('POST','onesa/native-session',{platform:platform==='ios'?'android':'ios',accessToken:token})).statusCode,401);
  }
  role='agent'; assert.equal((await login()).statusCode,401,'a site-operator grant cannot create a customer session');
  role='support'; assert.equal((await login()).statusCode,401,'a support grant cannot create a customer session');
  role='agent'; extraRoles=['admin']; globalRoles=[]; factor=now();
  assert.equal((await login(true)).statusCode,401,'an admin grant cannot fall through to an agent binding when roles are ordered agent first');
  extraRoles=['support'];
  assert.equal((await login(true)).statusCode,401,'multiple local staff roles are rejected as ambiguous');
  extraRoles=[];
  role='customer';
  role='agent';
  const agentNative=await nativeToken('pasofi_synthetic_ios');
  assert.equal((await request('POST','onesa/native-session',{platform:'ios',accessToken:agentNative})).statusCode,401,'a site-operator grant cannot create a native customer session');
  role='customer';
  const good=await login();
  assert.equal(good.statusCode,200,good.body);
  assert.equal(good.json().customerId,customer); assert.equal(good.json().returnTo,'/#history');
  assert.equal((await login()).json().customerId,customer);
  const browser=cookie(good,'demo_session');
  const handoff=await request('POST','handoff',{},browser);
  assert.equal(handoff.statusCode,201,handoff.body);
  const redeemed=await request('POST','handoff/redeem',{handoffCode:handoff.json().handoffCode});
  assert.equal(redeemed.json().customerId,customer);assert.equal((await request('POST','handoff/redeem',{handoffCode:handoff.json().handoffCode})).statusCode,401);
  assert.equal((await login(true)).statusCode,401);
  role='admin';globalRoles=[];assert.equal((await login(true)).statusCode,401,'product-admin cannot use an agent binding');
  globalRoles=['global_admin'];factor=now();
  assert.equal((await login(true)).statusCode,401,'legacy global-admin cannot bypass the local product role approval');
  const personal=await login();
  assert.equal(personal.statusCode,200,'approved administrator can open the same personal customer account');
  assert.equal((await request('GET','session',undefined,cookie(personal,'demo_session'))).json().customerId,customer);
  accountId=randomUUID();
  const entry=await login(true);
  assert.equal(entry.statusCode,200,entry.body);
  const unbound=cookie(entry,'staff_session');
  const pending=await request('GET','staff/session',undefined,unbound);
  assert.equal(pending.json().status,'pending');
  assert.equal(pending.json().role,'admin');
  assert.deepEqual(pending.json().siteIds,[]);
  assert.equal((await request('GET','staff/users',undefined,unbound)).statusCode,403,'staff administration requires the separate resource approval');
  const firstCustomer=await login();
  assert.equal(firstCustomer.statusCode,200,firstCustomer.body);
  const separate=(await request('GET','session',undefined,cookie(firstCustomer,'demo_session'))).json().customerId;
  assert.ok(separate && separate!==customer);
  for(const platform of ['ios','android']){
    const token=await nativeToken(platform==='ios'?'pasofi_synthetic_ios':'pasofi_synthetic_android');
    const own=await request('POST','onesa/native-session',{platform,accessToken:token});
    assert.equal(own.statusCode,200,own.body);
    assert.equal(own.json().customerId,separate);
  }
  factor=now()-301;assert.equal((await login()).statusCode,401);
  factor=now();accountId=stable;
  globalRoles=[];
  await db.query("UPDATE staff_users SET role='admin',site_ids='{}',version=version+1 WHERE id=$1",[operator]);
  const expiring=await request('POST','staff/onesa/start',{});
  const expiredState=new URL(expiring.json().authorizationUrl).searchParams.get('state');
  await db.query("UPDATE staff_onesa_flows SET expires_at=now()-interval '1 second'");
  const expiredStaffFlow=await request('POST','staff/onesa/complete',{code:'unused',state:expiredState},cookie(expiring,'onesa_flow'));
  assert.equal(expiredStaffFlow.statusCode,401);
  assert.equal(expiredStaffFlow.json().error,'staff_sign_in_expired');
  offerRefresh=true;const approvedAdmin=await login(true);offerRefresh=false;assert.equal(approvedAdmin.statusCode,200,approvedAdmin.body);
  const adminCookie=cookie(approvedAdmin,'staff_session');
  const adminSession=await request('GET','staff/session',undefined,adminCookie);
  assert.equal(adminSession.json().staffId,operator);
  assert.equal(adminSession.json().role,'admin');assert.deepEqual(adminSession.json().siteIds,[]);
  assert.deepEqual((await request('GET','staff/administration',undefined,adminCookie)).json(), { requests: [] });
  assert.equal((await request('POST','staff/administration',{action:'invite',email:'new-seller@example.invalid'},adminCookie)).statusCode, 200);
  assert.equal(administrationWrites, 1);
  // A refused write must keep the refresh token it rotated: the next request
  // still signs in instead of presenting an already used token.
  const renewalsBefore=refreshCalls;
  const expireAccess=()=>db.query("UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 second',staff_mfa_at=now()-interval '6 minutes' WHERE id=(SELECT renewal_id FROM staff_onesa_sessions WHERE token_hash=$1)",[createHash('sha256').update(adminCookie.split('=')[1]).digest()]);
  // An access request needs the code of a new sign-in, which Onesa itself would ask for as well.
  const recentCode=interval=>db.query('UPDATE staff_onesa_sessions SET created_at=now()-$2::interval WHERE token_hash=$1',[createHash('sha256').update(adminCookie.split('=')[1]).digest(),interval]);
  await recentCode('5 minutes');
  for(const [path,body,error='staff_mfa_required'] of [['staff/administration',{action:'invite',email:'new-seller@example.invalid'},'staff_code_required'],
    [`staff/users/${randomUUID()}/decision`,{expectedVersion:1,status:'disabled',reason:'Refused without fresh MFA'}],
    [`staff/users/${randomUUID()}/revoke-sessions`,{expectedVersion:1,reason:'Refused without fresh MFA'}],
    [`staff/users/${randomUUID()}/recover-mfa`,{expectedVersion:1,reason:'Refused without fresh MFA'}]]){
    assert.equal((await expireAccess()).rowCount,1);
    const refused=await request('POST',path,body,adminCookie);
    assert.equal(refused.statusCode,428,refused.body);assert.equal(refused.json().error,error);
    await expireAccess();
    const next=await request('GET','staff/session',undefined,adminCookie);
    assert.equal(next.statusCode,200,`${path} lost the rotated token: ${next.body}`);
  }
  assert.equal(refreshCalls-renewalsBefore,8);assert.equal(administrationWrites, 1);
  refreshCalls=renewalsBefore;
  await db.query("UPDATE staff_users SET role='agent',site_ids=$2,version=version+1 WHERE id=$1",[operator,[site]]);
  assert.equal((await request('GET','staff/session',undefined,adminCookie)).statusCode,401,'a changed local approval retires the managed administrator session');
  role='customer';products=['pasofi','smart-farmer'];
  assert.equal((await login()).statusCode,401,'roles cannot be interpreted across multiple product namespaces');
  products=['pasofi'];
  role='agent';globalRoles=[];factor=now()-301;assert.equal((await login(true)).statusCode,401);
  factor=now();const staff=await login(true);assert.equal(staff.statusCode,200,staff.body);
  const staffCookie=cookie(staff,'staff_session');
  const me=await request('GET','staff/session',undefined,staffCookie);assert.equal(me.json().staffId,operator);assert.deepEqual(me.json().siteIds,[site]);
  assert.equal((await request('GET','staff/users',undefined,staffCookie)).statusCode,403);
  assert.equal((await request('POST','staff/administration',{action:'invite',email:'blocked@example.invalid'},staffCookie)).statusCode,403);
  assert.equal(administrationWrites, 1);
  aud='https://other.example.invalid';assert.equal((await login()).statusCode,401);aud=audience;
  accessSubject='auth0|different';assert.equal((await login()).statusCode,401);accessSubject=providerSubject;
  role='customer';lifetime=1200;
  assert.equal((await login()).statusCode,200,'a longer provider TTL still gets a five-minute local authorization window');
  lifetime=300;offerRefresh=true;
  const member=await login();
  assert.equal(member.statusCode,200,member.body);
  assert.match(query.get('scope'),/\boffline_access\b/);
  const memberCookie=cookie(member,'demo_session');
  const freshHandoff=await request('POST','handoff',{},memberCookie);
  const secondBrowser=await request('POST','handoff/redeem',{handoffCode:freshHandoff.json().handoffCode});
  assert.equal(secondBrowser.statusCode,200,secondBrowser.body);
  const secondCookie=cookie(secondBrowser,'demo_session');
  const hash = browserCookie => createHash('sha256').update(browserCookie.split('=')[1]).digest();
  await db.query("UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 second' WHERE id=(SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1)",[hash(memberCookie)]);
  const concurrent=await Promise.all([memberCookie,secondCookie,memberCookie].map(proof=>request('GET','session',undefined,proof)));
  assert.ok(concurrent.every(result=>result.statusCode===200&&result.json().customerId===customer&&result.json().email===profileEmail));
  assert.equal(refreshCalls,1,'a handoff and a browser share one rotating token');
  assert.ok(profileAccessHashes.slice(-3).every(value=>value===refreshedAccessHash),'profile lookup uses the validated refreshed access token');
  await db.query("UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 second' WHERE id=(SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1)",[hash(memberCookie)]);
  rejectRefresh=true;
  const expired=await request('GET','session',undefined,memberCookie);
  assert.equal(expired.json().error,'onesa_sign_in_required');
  assert.equal((await request('POST','session',undefined,memberCookie)).json().error,'onesa_sign_in_required');
  rejectRefresh=false;role='agent';factor=now();
  const operatorLogin=await login(true);
  assert.equal(operatorLogin.statusCode,200,operatorLogin.body);
  const operatorCookie=cookie(operatorLogin,'staff_session');
  await db.query("UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 second',staff_mfa_at=now()-interval '6 minutes' WHERE id=(SELECT renewal_id FROM staff_onesa_sessions WHERE token_hash=$1)",[hash(operatorCookie)]);
  const operationCredential=await new SignJWT({scope:'staff:resolve'}).setProtectedHeader({alg:'HS256'})
    .setIssuer('prepaid-access').setSubject('prepaid-access').setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(process.env.INTERNAL_IDENTITY_SECRET || 'fixture-secret-identity-scope-123456789'));
  process.env.INTERNAL_IDENTITY_SECRET ??= 'fixture-secret-identity-scope-123456789';
  const currentStaff=await app.inject({url:'/internal/v1/staff/session',headers:{cookie:operatorCookie,authorization:'Bearer '+operationCredential}});
  assert.equal(currentStaff.statusCode,200,currentStaff.body);
  assert.ok(Date.now()-Date.parse(currentStaff.json().mfaVerifiedAt)>300000,'token renewal does not make the operator MFA fresh again');
  offerRefresh=false;
  process.env.SESSION_CREATION_SECRET='DEMO_ONLY_isolated_guest_claim_secret_123456789';
  const guestRequest=await app.inject({method:'POST',url:'/v1/session',headers:{origin,'idempotency-key':randomBytes(32).toString('base64url')}});
  assert.equal(guestRequest.statusCode,201,guestRequest.body);
  const guestCookie=cookie(guestRequest,'demo_session'), guestId=guestRequest.json().customerId;
  const callsBeforeGuest = userInfoRequests;
  assert.deepEqual((await request('GET','session',undefined,guestCookie)).json(),{customerId:guestId,guest:true});
  assert.equal(userInfoRequests,callsBeforeGuest,'guest sessions never request profile metadata');
  // A flow stores which guest it was started for; only that guest can be claimed when it completes.
  const boundGuest = async () => (await db.query('SELECT guest_session_hash FROM customer_onesa_flows WHERE state_hash=$1',
    [createHash('sha256').update(query.get('state')).digest()])).rows.map(row=>row.guest_session_hash?.toString('hex') ?? null);
  // Without anything else the page says only that it must not lose a guest. `bound` is what the server must decide
  // from the cookie; `returning` is the cookie the browser holds when the sign-in comes back.
  const signInWith = async (presented,{start={leaveGuest:false},bound=true,signup=false,answer={},beforeComplete,returning=presented}={}) => {
    const started=await request('POST','onesa/start',{returnTo:'/#history',...start,...(signup?{signup:true}:{})},presented);
    assert.equal(started.statusCode,200,started.body);
    query=new URL(started.json().authorizationUrl).searchParams;
    assert.equal(query.get('prompt'),'login');
    assert.equal(query.get('max_age'),bound?'0':null);
    assert.equal(query.get('screen_hint'),signup?'signup':null);
    assert.equal(query.get('acr_values'),'urn:onesa:authentication:pasofi-customer','a customer entry requests only the customer role');
    assert.deepEqual(await boundGuest(),[bound?hash(presented).toString('hex'):null]);
    await beforeComplete?.();
    return request('POST','onesa/complete',{code:'claim',state:query.get('state'),...answer},
      [...(returning?[returning]:[]),cookie(started,'onesa_customer_flow')].join('; '));
  };
  const claimGuest = ({presented=guestCookie,...options}={}) => signInWith(presented,{start:{claimGuest:true},...options});
  role='customer';accountId=stable;
  assert.equal((await claimGuest()).json().error,'guest_transfer_requires_review');
  assert.equal((await request('GET','session',undefined,guestCookie)).json().customerId,guestId);
  accountId=randomUUID();
  const mergedGuest=await claimGuest();
  assert.equal(mergedGuest.statusCode,200,mergedGuest.body);
  assert.equal(mergedGuest.json().customerId,guestId);
  assert.equal((await request('GET','session',undefined,guestCookie)).statusCode,401);
  assert.deepEqual((await request('GET','session',undefined,cookie(mergedGuest,'demo_session'))).json(),{customerId:guestId,guest:false,email:profileEmail});
  const newGuest = async () => {
    const created=await app.inject({method:'POST',url:'/v1/session',headers:{origin,'idempotency-key':randomBytes(32).toString('base64url')}});
    assert.equal(created.statusCode,201,created.body);
    return {cookie:cookie(created,'demo_session'),id:created.json().customerId};
  };
  const guestRows = async id => (await db.query('SELECT * FROM customer_sessions WHERE customer_id=$1 ORDER BY token_hash',[id])).rows;
  const linked = async id => (await db.query('SELECT issuer,subject FROM customer_onesa_identities WHERE customer_id=$1',[id])).rows;
  await t.test('signing up keeps what the guest bought', async () => {
    const guest = await newGuest();
    accountId = randomUUID();
    const off = await request('POST','onesa/start',{signup:true,claimGuest:true},guest.cookie);
    assert.equal(off.statusCode,403,off.body);
    assert.deepEqual(off.json(),{error:'onesa_signup_unavailable'},'keeping purchases does not switch sign-up on');
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    try {
      const signedUp = await claimGuest({presented:guest.cookie,signup:true});
      assert.equal(signedUp.statusCode,200,signedUp.body);
      assert.equal(signedUp.json().customerId,guest.id,'the new account is the guest that bought here');
      assert.equal(signedUp.json().returnTo,'/#history');
      assert.deepEqual(await linked(guest.id),[{issuer:legacy,subject:accountId}]);
      assert.deepEqual((await request('GET','session',undefined,cookie(signedUp,'demo_session'))).json(),{customerId:guest.id,guest:false,email:profileEmail});
      assert.equal((await request('GET','session',undefined,guest.cookie)).statusCode,401,'the guest session ends once it is an account');
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
  });
  await t.test('a browser whose guest has nothing left opens the existing account and leaves the guest alone', async () => {
    const guest = await newGuest(), before = await guestRows(guest.id);
    assert.equal(before.length,1);
    accountId = stable;
    for (const answer of [{},{openExisting:false}]) {
      const review = await claimGuest({presented:guest.cookie,answer});
      assert.equal(review.statusCode,409,review.body);
      assert.deepEqual(review.json(),{error:'guest_transfer_requires_review'});
      assert.equal(review.cookies.some(value=>value.name.endsWith('demo_session')),false,'a refusal sets no session');
      assert.deepEqual(await guestRows(guest.id),before);
    }
    const opened = await claimGuest({presented:guest.cookie,answer:{openExisting:true}});
    assert.equal(opened.statusCode,200,opened.body);
    assert.equal(opened.json().customerId,customer,'the login opens the account it already has');
    assert.equal(opened.json().returnTo,'/#history');
    const openedCookie = cookie(opened,'demo_session');
    assert.notEqual(openedCookie,guest.cookie);
    assert.deepEqual((await request('GET','session',undefined,openedCookie)).json(),{customerId:customer,guest:false,email:profileEmail});
    // Nothing moved: the guest keeps its own session and purchases, and no login owns it.
    assert.deepEqual(await guestRows(guest.id),before,'the guest session row is untouched');
    assert.deepEqual(await linked(guest.id),[]);
    assert.deepEqual(await linked(customer),[{issuer:legacy,subject:stable}]);
    assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true});
    // Later the same guest can still become a new account.
    accountId = randomUUID();
    assert.equal((await claimGuest({presented:guest.cookie})).json().customerId,guest.id);
  });
  await t.test('openExisting never changes the result for a login without an account', async () => {
    const guest = await newGuest();
    accountId = randomUUID();
    const claimed = await claimGuest({presented:guest.cookie,answer:{openExisting:true}});
    assert.equal(claimed.statusCode,200,claimed.body);
    assert.equal(claimed.json().customerId,guest.id,'the guest is claimed, not left behind');
    assert.deepEqual(await linked(guest.id),[{issuer:legacy,subject:accountId}]);
    assert.ok((await guestRows(guest.id)).every(row=>row.revoked_at),'existing guest sessions end at the claim');
    assert.equal((await request('GET','session',undefined,guest.cookie)).statusCode,401);
    assert.deepEqual((await request('GET','session',undefined,cookie(claimed,'demo_session'))).json(),{customerId:guest.id,guest:false,email:profileEmail});
  });
  await t.test('openExisting keeps every other refusal', async () => {
    const guest = await newGuest(), other = await newGuest();
    accountId = stable;
    const malformed = await claimGuest({presented:guest.cookie,answer:{openExisting:'sometimes'}});
    assert.equal(malformed.statusCode,400,malformed.body);
    // Another guest's cookie cannot finish this browser's flow.
    const started = await request('POST','onesa/start',{claimGuest:true},guest.cookie);
    query = new URL(started.json().authorizationUrl).searchParams;
    const swapped = await request('POST','onesa/complete',{code:'claim',state:query.get('state'),openExisting:true},
      [other.cookie,cookie(started,'onesa_customer_flow')].join('; '));
    assert.equal(swapped.statusCode,401,swapped.body);
    assert.deepEqual(swapped.json(),{error:'onesa_sign_in_rejected'});
    // A guest signed out in the meantime is not quietly ignored.
    const ended = await claimGuest({presented:other.cookie,answer:{openExisting:true},
      beforeComplete:async()=>assert.equal((await request('DELETE','session',undefined,other.cookie)).statusCode,204)});
    assert.equal(ended.statusCode,409,ended.body);
    assert.deepEqual(ended.json(),{error:'guest_session_changed'});
    // A deleted account stays closed, with and without a guest to keep.
    accountId = randomUUID();
    const member = await login();
    assert.equal(member.statusCode,200,member.body);
    const closedCustomer = member.json().customerId;
    await db.query('INSERT INTO customer_account_closures(customer_id,provider_deleted_at) VALUES($1,now())',[closedCustomer]);
    const sessions = async () => (await db.query('SELECT 1 FROM customer_onesa_sessions WHERE customer_id=$1',[closedCustomer])).rowCount;
    const guestBefore = await guestRows(guest.id), sessionsBefore = await sessions();
    for (const answer of [{},{openExisting:true}]) {
      const refused = await claimGuest({presented:guest.cookie,answer});
      assert.equal(refused.statusCode,403,refused.body);
      assert.deepEqual(refused.json(),{error:'account_closed'});
      assert.equal(refused.cookies.some(value=>value.name.endsWith('demo_session')),false);
    }
    assert.equal(await sessions(),sessionsBefore,'no session is stored for a deleted account');
    assert.deepEqual(await guestRows(guest.id),guestBefore);
    assert.deepEqual(await linked(guest.id),[]);
    assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true});
  });
  const sessionSet = response => response.cookies.some(value=>value.name.endsWith('demo_session'));
  await t.test('a page that could not check its guest still keeps the guest\'s purchases', async () => {
    for (const start of [{leaveGuest:false},{leaveGuest:false,claimGuest:false},{leaveGuest:false,claimGuest:true}]) {
      const label = JSON.stringify(start), guest = await newGuest(), before = await guestRows(guest.id);
      // The login already has an account: nothing is merged, opened or ended.
      accountId = stable;
      const review = await signInWith(guest.cookie,{start});
      assert.equal(review.statusCode,409,label+review.body);
      assert.deepEqual(review.json(),{error:'guest_transfer_requires_review'},label);
      assert.equal(sessionSet(review),false,'a refusal sets no session '+label);
      assert.deepEqual(await guestRows(guest.id),before,label);
      assert.deepEqual(await linked(guest.id),[],label);
      assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true},'the guest stays signed in '+label);
      // A login without an account becomes this guest's account.
      accountId = randomUUID();
      const claimed = await signInWith(guest.cookie,{start});
      assert.equal(claimed.statusCode,200,label+claimed.body);
      assert.equal(claimed.json().customerId,guest.id,label);
      assert.deepEqual(await linked(guest.id),[{issuer:legacy,subject:accountId}],label);
      assert.equal((await request('GET','session',undefined,guest.cookie)).statusCode,401,'the guest session ends once it is an account '+label);
      assert.deepEqual((await request('GET','session',undefined,cookie(claimed,'demo_session'))).json(),{customerId:guest.id,guest:false,email:profileEmail},label);
    }
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    try {
      const guest = await newGuest();
      accountId = randomUUID();
      const signedUp = await signInWith(guest.cookie,{signup:true});
      assert.equal(signedUp.statusCode,200,signedUp.body);
      assert.equal(signedUp.json().customerId,guest.id,'signing up keeps it too');
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
  });
  await t.test('the website from before leaveGuest keeps the sign-in it was built for', async () => {
    // It can only say claimGuest or nothing. Its "Open my PasoFi account" sends nothing, so a 409 there would never end.
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    try {
      for (const start of [{},{claimGuest:false}]) {
        const label = JSON.stringify(start), guest = await newGuest(), before = await guestRows(guest.id);
        accountId = stable;
        assert.equal((await signInWith(guest.cookie,{start:{claimGuest:true}})).json().error,'guest_transfer_requires_review',label);
        for (const signup of [false,true]) {
          const opened = await signInWith(guest.cookie,{start,signup,bound:false});
          assert.equal(opened.statusCode,200,label+opened.body);
          assert.equal(opened.json().customerId,customer,'the login opens the account it already has '+label);
          assert.equal(opened.json().returnTo,'/#history',label);
          assert.deepEqual((await request('GET','session',undefined,cookie(opened,'demo_session'))).json(),{customerId:customer,guest:false,email:profileEmail},label);
          assert.deepEqual(await guestRows(guest.id),before,'the guest session row is untouched '+label);
        }
        const newcomer = accountId = randomUUID();
        const separate = await signInWith(guest.cookie,{start,bound:false});
        assert.equal(separate.statusCode,200,label+separate.body);
        assert.ok(![guest.id,customer].includes(separate.json().customerId),label);
        assert.deepEqual(await linked(separate.json().customerId),[{issuer:legacy,subject:newcomer}],label);
        assert.deepEqual(await linked(guest.id),[],label);
        assert.deepEqual(await guestRows(guest.id),before,label);
        assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true},label);
      }
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
  });
  await t.test('leaveGuest opens the existing account and leaves the guest untouched', async () => {
    // Asking for both is still an agreement to go without the guest.
    for (const start of [{leaveGuest:true},{leaveGuest:true,claimGuest:true}]) {
      const label = JSON.stringify(start), guest = await newGuest(), before = await guestRows(guest.id);
      assert.equal(before.length,1);
      accountId = stable;
      assert.equal((await signInWith(guest.cookie)).json().error,'guest_transfer_requires_review',label);
      const opened = await signInWith(guest.cookie,{start,bound:false});
      assert.equal(opened.statusCode,200,label+opened.body);
      assert.equal(opened.json().customerId,customer,'the login opens the account it already has '+label);
      assert.equal(opened.json().returnTo,'/#history',label);
      const openedCookie = cookie(opened,'demo_session');
      assert.notEqual(openedCookie,guest.cookie);
      assert.deepEqual((await request('GET','session',undefined,openedCookie)).json(),{customerId:customer,guest:false,email:profileEmail},label);
      assert.deepEqual(await guestRows(guest.id),before,'the guest session row is untouched '+label);
      assert.deepEqual(await linked(guest.id),[],label);
      assert.deepEqual(await linked(customer),[{issuer:legacy,subject:stable}],label);
      assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true},label);
    }
  });
  await t.test('leaveGuest with a login that has no account makes a separate one', async () => {
    const guest = await newGuest(), before = await guestRows(guest.id);
    const newcomer = accountId = randomUUID();
    const opened = await signInWith(guest.cookie,{start:{leaveGuest:true},bound:false});
    assert.equal(opened.statusCode,200,opened.body);
    const separate = opened.json().customerId;
    assert.notEqual(separate,guest.id); assert.notEqual(separate,customer);
    assert.deepEqual(await linked(separate),[{issuer:legacy,subject:newcomer}]);
    assert.deepEqual(await linked(guest.id),[]);
    assert.deepEqual(await guestRows(guest.id),before,'the guest session row is untouched');
    assert.deepEqual(await guestRows(separate),[],'the new account has no guest session');
    assert.deepEqual((await request('GET','session',undefined,cookie(opened,'demo_session'))).json(),{customerId:separate,guest:false,email:profileEmail});
    assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true});
    // The guest that was left can still become the account of another login, but no longer of this one.
    assert.equal((await signInWith(guest.cookie)).json().error,'guest_transfer_requires_review');
    accountId = randomUUID();
    assert.equal((await signInWith(guest.cookie)).json().customerId,guest.id);
  });
  await t.test('a guest that appears while signing in is not left behind', async () => {
    accountId = stable;
    const member = await login();
    assert.equal(member.statusCode,200,member.body);
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    try {
      // The sign-in started without a guest; another tab bought something before it came back.
      for (const [label,presented,options] of [
        ['no session',undefined,{}], ['signing up',undefined,{signup:true}], ['a member',cookie(member,'demo_session'),{}],
        ['claimGuest false',undefined,{start:{leaveGuest:false,claimGuest:false}}],
        ['nothing left to use',undefined,{answer:{openExisting:true}}],
      ]) for (const account of [stable,randomUUID()]) {
        const guest = await newGuest(), before = await guestRows(guest.id), exchanged = codeExchanges;
        accountId = account;
        const refused = await signInWith(presented,{...options,bound:false,returning:guest.cookie});
        assert.equal(refused.statusCode,409,label+refused.body);
        assert.deepEqual(refused.json(),{error:'guest_session_changed'},label);
        assert.equal(sessionSet(refused),false,'the browser keeps its guest: '+label);
        assert.equal(codeExchanges,exchanged,'the code is not exchanged: '+label);
        assert.deepEqual(await guestRows(guest.id),before,label);
        assert.deepEqual(await linked(guest.id),[],label);
        assert.equal((await db.query('SELECT 1 FROM customer_onesa_identities WHERE subject=$1',[account])).rowCount,account===stable?1:0,'no account is made: '+label);
        assert.deepEqual(await boundGuest(),[],'the sign-in cannot be repeated without the guest: '+label);
        assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true},label);
        // Signing in once more ties the new sign-in to that guest.
        const again = await signInWith(guest.cookie,options);
        if (account !== stable) {
          assert.equal(again.statusCode,200,label+again.body);
          assert.equal(again.json().customerId,guest.id,'the guest becomes the new account: '+label);
        } else if (options.answer?.openExisting) {
          assert.equal(again.json().customerId,customer,label);
          assert.deepEqual(await guestRows(guest.id),before,label);
        } else assert.deepEqual(again.json(),{error:'guest_transfer_requires_review'},label);
      }
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
  });
  await t.test('a guest that appears does not stop a sign-in that never promised to keep one', async () => {
    accountId = stable;
    // The service before this rule stored its sign-ins without the promise. They finish after the update.
    const stored = () => db.query('UPDATE customer_onesa_flows SET keeps_guest=DEFAULT WHERE state_hash=$1',
      [createHash('sha256').update(query.get('state')).digest()]);
    for (const [label,options] of Object.entries({
      'older website':{start:{}}, 'older website, claimGuest false':{start:{claimGuest:false}},
      agreed:{start:{leaveGuest:true}}, 'started before the update':{beforeComplete:stored},
    })) {
      const guest = await newGuest(), before = await guestRows(guest.id);
      const opened = await signInWith(undefined,{...options,bound:false,returning:guest.cookie});
      assert.equal(opened.statusCode,200,label+opened.body);
      assert.equal(opened.json().customerId,customer,label);
      assert.deepEqual((await request('GET','session',undefined,cookie(opened,'demo_session'))).json(),{customerId:customer,guest:false,email:profileEmail},label);
      assert.deepEqual(await guestRows(guest.id),before,label);
      assert.deepEqual(await linked(guest.id),[],label);
      assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true},label);
    }
  });
  await t.test('a cookie without a live guest starts and finishes an ordinary sign-in', async () => {
    const past = await newGuest(), ended = await newGuest(), minted = 'pamofi_demo_session='+randomBytes(32).toString('base64url');
    assert.equal(past.cookie.split('=')[0],'pamofi_demo_session');
    await db.query("UPDATE customer_sessions SET expires_at=now()-interval '1 second' WHERE customer_id=$1",[past.id]);
    assert.equal((await request('DELETE','session',undefined,ended.cookie)).statusCode,204);
    // A guest-style session of an account that has a login is not a guest.
    await db.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",[hash(minted),customer]);
    accountId = stable;
    const member = await login();
    assert.equal(member.statusCode,200,member.body);
    const flows = async () => (await db.query('SELECT 1 FROM customer_onesa_flows')).rowCount;
    for (const [label,presented] of Object.entries({
      expired:past.cookie, revoked:ended.cookie, member:cookie(member,'demo_session'), 'account with a login':minted,
      unknown:'pamofi_demo_session='+randomBytes(32).toString('base64url'), malformed:'pamofi_demo_session=not-a-session', none:undefined,
    })) {
      const before = await flows();
      for (const start of [{claimGuest:true},{claimGuest:true,leaveGuest:true}]) {
        const refused = await request('POST','onesa/start',start,presented);
        assert.equal(refused.statusCode,409,label+refused.body);
        assert.deepEqual(refused.json(),{error:'guest_session_changed'},label);
        assert.equal(refused.cookies.length,0,label);
      }
      assert.equal(await flows(),before,'no flow is stored without the guest it should keep: '+label);
      // The last one gets this cookie only while it is signing in.
      for (const [start,atStart] of [[{},presented],[{leaveGuest:true},presented],[{leaveGuest:false},presented],[{leaveGuest:false},undefined]]) {
        const opened = await signInWith(atStart,{start,bound:false,returning:presented});
        assert.equal(opened.statusCode,200,label+opened.body);
        assert.equal(opened.json().customerId,customer,label);
        assert.deepEqual((await request('GET','session',undefined,cookie(opened,'demo_session'))).json(),{customerId:customer,guest:false,email:profileEmail},label);
      }
    }
    for (const guest of [past,ended]) assert.deepEqual(await linked(guest.id),[],'an ended guest is never claimed');
    await db.query('DELETE FROM customer_sessions WHERE token_hash=$1',[hash(minted)]);
  });
  await t.test('a malformed or misplaced leaveGuest is refused before anything starts', async () => {
    const guest = await newGuest(), before = await guestRows(guest.id);
    const flows = async () => (await db.query('SELECT 1 FROM customer_onesa_flows')).rowCount, stored = await flows();
    for (const presented of [guest.cookie,undefined]) for (const leaveGuest of ['sometimes','yes',2,{agreed:true}]) {
      const malformed = await request('POST','onesa/start',{leaveGuest},presented);
      assert.equal(malformed.statusCode,400,JSON.stringify(leaveGuest)+malformed.body);
      assert.equal(malformed.cookies.length,0);
    }
    assert.equal(await flows(),stored,'no flow is stored');
    // Only a new sign-in can leave the guest: neither a running one nor the app's request accepts it.
    accountId = stable;
    const late = await signInWith(guest.cookie,{answer:{leaveGuest:true}});
    assert.equal(late.statusCode,400,late.body);
    assert.equal(sessionSet(late),false);
    const native = await request('POST','onesa/native-session',{platform:'ios',accessToken:await nativeToken('pasofi_synthetic_ios'),leaveGuest:true},guest.cookie);
    assert.equal(native.statusCode,400,native.body);
    assert.deepEqual(await guestRows(guest.id),before);
    assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true});
  });
  // The app keeps its guest purchases under the same rules, but its request must ask for it.
  for(const platform of ['ios','android']) {
    const client=platform==='ios'?'pasofi_synthetic_ios':'pasofi_synthetic_android', guest=await newGuest();
    const claim=async(presented,claimGuest=true)=>request('POST','onesa/native-session',{platform,accessToken:await nativeToken(client),claimGuest},presented);
    accountId=stable;
    const review=await claim(guest.cookie);
    assert.equal(review.statusCode,409,review.body); assert.equal(review.json().error,'guest_transfer_requires_review');
    assert.equal((await claim(guest.cookie,false)).json().error,'session_already_exists');
    assert.equal((await claim(undefined)).json().error,'guest_session_changed');
    assert.equal((await claim('demo_session='+randomBytes(32).toString('base64url'))).json().error,'guest_session_changed');
    assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true},'a refused claim keeps the guest session');
    accountId=randomUUID();
    const kept=await claim(guest.cookie);
    assert.equal(kept.statusCode,200,kept.body); assert.equal(kept.json().customerId,guest.id);
    assert.equal((await request('GET','session',undefined,guest.cookie)).statusCode,401,'the guest session ends once it is an account');
    const member=cookie(kept,'demo_session');
    assert.equal((await request('GET','session',undefined,member)).json().guest,false);
    accountId=randomUUID();
    assert.equal((await claim(member)).json().error,'guest_session_changed','a signed-in account cannot be claimed as a guest');
    // Opening an account that already exists: the app ends its guest session first, then signs in without it.
    const spent=await newGuest();
    accountId=stable;
    assert.equal((await claim(spent.cookie)).json().error,'guest_transfer_requires_review');
    assert.equal((await request('DELETE','session',undefined,spent.cookie)).statusCode,204);
    const opened=await claim(undefined,false);
    assert.equal(opened.statusCode,200,opened.body); assert.equal(opened.json().customerId,customer);
    assert.deepEqual((await request('GET','session',undefined,cookie(opened,'demo_session'))).json(),{customerId:customer,guest:false,email:profileEmail});
    assert.deepEqual(await linked(spent.id),[],'the guest is never merged into that account');
  }
  const applicantId = randomUUID();
  accountId = applicantId;
  role = 'agent';
  factor = now();
  personEmail = 'new-seller-' + applicantId + '@example.invalid';
  process.env.PASOFI_ONESA_STAFF_ONBOARDING = 'true';
  try {
    const application = await login(true);
    assert.equal(application.statusCode, 403);
    assert.equal(application.json().error, 'staff_assignment_pending');
    assert.deepEqual((await db.query(`SELECT u.email,u.status,u.role,u.site_ids
      FROM staff_users u JOIN staff_onesa_bindings b ON b.staff_id=u.id WHERE b.subject=$1`, [applicantId])).rows,
    [{ email: personEmail, status: 'pending', role: null, site_ids: [] }]);
    // Managed administrator onboarding uses production's separate local approval.
    const administratorId = randomUUID();
    const administratorEmail = 'new-admin-' + administratorId + '@example.invalid';
    accountId = administratorId;
    role = 'administrator';
    factor = now();
    personEmail = administratorEmail;
    await app.close();
    Object.assign(process.env, { APP_ENV: 'production', NODE_ENV: 'production' });
    app = buildApp();

    const administrator = await login(true);
    assert.equal(administrator.statusCode, 403, administrator.body);
    assert.equal(administrator.json().error, 'staff_assignment_pending');
    assert.equal(administrator.cookies.some(value => value.name.endsWith('staff_session')), false);
    assert.equal((await login(true)).json().error, 'staff_assignment_pending');

    const reviewerSubject = randomUUID();
    await db.query(`INSERT INTO staff_users(id,email,display_name,password_hash,status,role)
      VALUES($1,$2,'Isolated reviewer','disabled','approved','admin')`, [reviewerSubject, reviewerSubject + '@example.invalid']);
    await db.query('INSERT INTO staff_onesa_bindings(issuer,subject,staff_id) VALUES($1,$2,$2)', [legacy, reviewerSubject]);
    accountId = reviewerSubject;
    const reviewer = await login(true);
    assert.equal(reviewer.statusCode, 200, reviewer.body);
    const reviewerCookie = cookie(reviewer, 'staff_session');
    const reviewList = await request('GET', 'staff/users', undefined, reviewerCookie);
    assert.equal(reviewList.statusCode, 200, reviewList.body);
    const applications = reviewList.json().users.filter(user => user.email === administratorEmail);
    assert.equal(applications.length, 1);
    const [pending] = applications;
    assert.equal(pending.status, 'pending');
    assert.equal(pending.role, null);
    assert.deepEqual(pending.siteIds, []);
    assert.equal(pending.managedSignIn, true);

    const decisionPath = `staff/users/${pending.staffId}/decision`;
    const decision = { expectedVersion: pending.version, status: 'approved', role: 'admin', siteIds: [], reason: 'Reviewed isolated administrator applicant' };
    assert.equal((await request('POST', decisionPath, decision)).statusCode, 401);
    const approval = await request('POST', decisionPath, decision, reviewerCookie);
    assert.equal(approval.statusCode, 200, approval.body);
    assert.equal(approval.json().status, 'approved');
    assert.equal(approval.json().role, 'admin');

    accountId = administratorId;
    const approved = await login(true);
    assert.equal(approved.statusCode, 200, approved.body);
    const approvedCookie = cookie(approved, 'staff_session');
    const administratorSession = await request('GET', 'staff/session', undefined, approvedCookie);
    assert.equal(administratorSession.json().staffId, pending.staffId);
    assert.equal(administratorSession.json().role, 'admin');
    assert.equal((await request('GET', 'staff/users', undefined, approvedCookie)).statusCode, 200);
    const selfReview = await request('POST', decisionPath, { ...decision, expectedVersion: approval.json().version }, approvedCookie);
    assert.equal(selfReview.json().error, 'self_decision_rejected');
  } finally {
    delete process.env.PASOFI_ONESA_STAFF_ONBOARDING;
    Object.assign(process.env, { APP_ENV: 'demo', NODE_ENV: 'development' });
    role = 'customer';
    personEmail = undefined;
  }
  accountId=stable;
  await app.close();app=buildApp();outage=true;
  assert.deepEqual((await request('GET','session',undefined,browser)).json(),{customerId:customer,guest:false});
  assert.equal((await request('GET','staff/session',undefined,staffCookie)).json().staffId,operator);
  assert.equal((await request('POST','onesa/start',{})).statusCode,503);
  await db.query("UPDATE customer_onesa_sessions SET expires_at=now()-interval '1 second' WHERE customer_id=$1",[customer]);
  assert.equal((await request('GET','session',undefined,browser)).statusCode,401);
  assert.equal((await db.query('SELECT customer_id FROM customer_onesa_identities WHERE issuer=$1 AND subject=$2',[legacy,stable])).rows[0].customer_id,customer);

  await app.close();
  process.env.PASOFI_ONESA_SESSION_DAYS = '30';
  app = buildApp();
  outage = false;
  assert.equal((await login()).statusCode,503,'a multi-day session requires a refresh credential');
  offerRefresh = true;
  const multiDay = await login();
  assert.equal(multiDay.statusCode,200,multiDay.body);
  const longCookie = cookie(multiDay,'demo_session');
  const expiry = await db.query(`UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 second'
    WHERE id=(SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1)
    RETURNING EXTRACT(epoch FROM (expires_at-now())) AS seconds`,[hash(longCookie)]);
  assert.ok(Number(expiry.rows[0].seconds) > 29 * 86400);
  assert.ok(Number(expiry.rows[0].seconds) <= 30 * 86400);
  rotateRefresh = false;
  assert.equal((await request('GET','session',undefined,longCookie)).json().error,'onesa_sign_in_required');
  assert.equal((await request('POST','session',undefined,longCookie)).json().error,'onesa_sign_in_required');
  delete process.env.PASOFI_ONESA_SESSION_DAYS;

  // Customers can stay signed in for 30 days. Staff stay signed in for 90 days without use.
  await app.close();
  process.env.PASOFI_ONESA_CUSTOMER_SESSION_DAYS = '31';
  app = buildApp();
  assert.equal((await request('POST','onesa/start',{})).statusCode,503,'an invalid customer session length turns sign-in off');
  await app.close();
  process.env.PASOFI_ONESA_CUSTOMER_SESSION_DAYS = '30';
  app = buildApp();
  rotateRefresh = true; offerRefresh = false; role = 'customer';
  assert.equal((await login()).statusCode,503,'a 30-day customer session requires a refresh credential');
  offerRefresh = true;
  const customerLogin = await login();
  assert.equal(customerLogin.statusCode,200,customerLogin.body);
  const remaining = async (table, browserCookie) => Number((await db.query(`SELECT EXTRACT(epoch FROM (r.expires_at-now())) AS seconds
    FROM onesa_session_renewals r JOIN ${table} s ON s.renewal_id=r.id WHERE s.token_hash=$1`,[hash(browserCookie)])).rows[0].seconds);
  const customerSeconds = await remaining('customer_onesa_sessions', cookie(customerLogin,'demo_session'));
  assert.ok(customerSeconds > 29 * 86400 && customerSeconds <= 30 * 86400, 'customers stay signed in for 30 days');
  role = 'agent'; factor = now();
  const staffLogin = await login(true);
  assert.equal(staffLogin.statusCode,200,staffLogin.body);
  const longStaffCookie = cookie(staffLogin,'staff_session');
  const staffSeconds = await remaining('staff_onesa_sessions', longStaffCookie);
  assert.ok(staffSeconds > 89 * 86400 && staffSeconds <= 90 * 86400, 'the customer length does not change the staff one');
  // A refresh that does not rotate still renews a staff session.
  rotateRefresh = false;
  await db.query("UPDATE onesa_session_renewals SET access_expires_at=now()-interval '1 second' WHERE id=(SELECT renewal_id FROM staff_onesa_sessions WHERE token_hash=$1)",[hash(longStaffCookie)]);
  assert.equal((await request('GET','staff/session',undefined,longStaffCookie)).json().staffId,operator);
  rotateRefresh = true;
  delete process.env.PASOFI_ONESA_CUSTOMER_SESSION_DAYS;
});
