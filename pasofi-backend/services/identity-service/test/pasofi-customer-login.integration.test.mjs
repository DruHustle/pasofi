import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { SignJWT, exportJWK, jwtVerify } from 'jose';
import pg from 'pg';
import { buildApp } from '../dist/app.js';
import { configureOnesaCustomer } from '../dist/onesa-customer.js';
import { pasofiCustomerId } from '../dist/onesa-staff.js';

// PasoFi customers sign in with PasoFi's own email-and-password login: a
// separate user store, a public client and a namespace of their own. Accounts
// made earlier with the shared Onesa login keep working unchanged.
test('PasoFi customer login keeps its own accounts and deletes them in the app', {
  skip: !process.env.PAMOFI_TEST_DATABASE_URL,
}, async t => {
  const issuer = 'https://auth.onesa.eu/', legacy = 'https://portal.example.invalid/api/v1/identity';
  const audience = 'https://api.pasofi.mobile.onesa.eu', origin = 'https://pasofi.example.invalid';
  const sharedClient = 'pasofi_isolated_client', customerClient = 'PasoFiCustomerApp0000000000001';
  const management = 'https://pasofi-test.eu.auth0.com', secret = randomBytes(48).toString('hex');
  const ns = 'https://onesa.eu/claims/', now = () => Math.floor(Date.now() / 1000);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...await exportJWK(publicKey), alg: 'RS256', use: 'sig', kid: 'one' }] };
  Object.assign(process.env, {
    APP_ENV:'demo',NODE_ENV:'development',PUBLIC_ORIGIN:origin,DATABASE_URL:process.env.PAMOFI_TEST_DATABASE_URL,
    STAFF_MFA_ENCRYPTION_KEY:randomBytes(32).toString('hex'),PASOFI_ONESA_MODE:'managed',PASOFI_ONESA_ISSUER:issuer,
    PASOFI_ONESA_RECORD_ISSUER:legacy,PASOFI_ONESA_CLIENT_ID:sharedClient,PASOFI_ONESA_CLIENT_SECRET:secret,
    PASOFI_ONESA_IOS_CLIENT_ID:'pasofi_synthetic_ios',PASOFI_ONESA_ANDROID_CLIENT_ID:'pasofi_synthetic_android',
    PASOFI_ONESA_REDIRECT_URI:origin+'/onesa-callback.html',PASOFI_ONESA_AUDIENCE:audience,PASOFI_ONESA_PUBLIC_JWKS:JSON.stringify(jwks),
    PASOFI_ONESA_SESSION_RENEWAL:'true',
  });
  for (const key of ['PASOFI_ONESA_CUSTOMER_CLIENT_ID','PASOFI_ONESA_CUSTOMER_CONNECTION','PASOFI_ONESA_MANAGEMENT_ORIGIN']) delete process.env[key];
  const db = new pg.Pool({ connectionString:process.env.PAMOFI_TEST_DATABASE_URL });
  t.after(()=>db.end());
  let app = buildApp();
  t.after(()=>app.close());
  const rebuild = async () => { await app.close(); app = buildApp(); };

  // Synthetic provider: the shared Onesa login, PasoFi's own login and the
  // tenant's Management API.
  let issue, query, flowCookie;
  const tokenRequests = [], refreshTokens = new Map(), users = new Map(), managementCalls = [];
  const accounts = [], verificationJobs = [];
  // Logins whose email the provider knows as something other than the usual confirmed one.
  const profiles = new Map();
  let managementDown = false, jobsDown = false, deleteFails = false;
  // Everyone this test signs in. Other test files use the same database at the same time.
  const people = new Set();
  const sign = (claims, target, subject, ttl = 300) => people.add(subject).add(claims[ns+'user_id']) && new SignJWT(claims).setIssuer(issuer).setAudience(target).setSubject(subject)
    .setProtectedHeader({alg:'RS256',kid:'one'}).setIssuedAt(now()).setExpirationTime(now()+ttl).sign(privateKey);
  t.mock.method(globalThis,'fetch', async (url,init)=>{
    const target = String(url);
    if (target.startsWith(management + '/')) {
      managementCalls.push((init.method || 'GET') + ' ' + target.slice(management.length));
      if (managementDown) return Response.json({error:'unavailable'},{status:503});
      assert.equal(init.redirect,'error');
      if (target === management + '/oauth/token') {
        assert.deepEqual(JSON.parse(init.body),{grant_type:'client_credentials',client_id:sharedClient,client_secret:secret,audience:management+'/api/v2/'});
        return Response.json({access_token:'synthetic-management-token',token_type:'Bearer',expires_in:86400});
      }
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-management-token');
      if (target.startsWith(management + '/api/v2/users-by-email?')) {
        const lookup = new URL(target).searchParams;
        assert.equal(lookup.get('fields'),'user_id,email_verified,identities');
        return Response.json(accounts.filter(account=>account.email===lookup.get('email')).map(account=>({user_id:account.user_id,
          email_verified:account.verified,identities:[{connection:account.connection,provider:'auth0',user_id:account.user_id.slice(6)}]})));
      }
      if (target === management + '/api/v2/jobs/verification-email') {
        assert.equal(init.method,'POST');
        if (jobsDown) return Response.json({error:'too_many_requests'},{status:429});
        verificationJobs.push(JSON.parse(init.body));
        return Response.json({id:'job_synthetic',status:'pending',type:'verification_email'},{status:201});
      }
      const user = decodeURIComponent(new URL(target).pathname.replace('/api/v2/users/',''));
      const connection = users.get(user);
      if (init.method === 'DELETE') {
        if (deleteFails) return Response.json({error:'unavailable'},{status:503});
        users.delete(user);
        return new Response(null,{status:connection ? 204 : 404});
      }
      assert.equal(new URL(target).searchParams.get('fields'),'user_id,identities');
      return connection ? Response.json({user_id:user,identities:[{connection,provider:'auth0',user_id:user.slice(6)}]})
        : Response.json({error:'not_found'},{status:404});
    }
    if (target === issuer+'.well-known/openid-configuration') return Response.json({
      issuer,authorization_endpoint:issuer+'authorize',token_endpoint:issuer+'oauth/token',jwks_uri:issuer+'keys',
      userinfo_endpoint:issuer+'userinfo',response_types_supported:['code'],subject_types_supported:['public'],
      id_token_signing_alg_values_supported:['RS256'],
    });
    if (target === issuer+'keys') return Response.json(jwks);
    if (target === issuer+'userinfo') {
      const { payload } = await jwtVerify(new Headers(init.headers).get('authorization').slice(7),publicKey,{issuer,audience});
      return Response.json({sub:payload.sub,...(profiles.get(payload.sub) ?? {email:'customer@example.invalid',email_verified:true})});
    }
    assert.equal(target,issuer+'oauth/token');
    const form = new URLSearchParams(init.body), headers = new Headers(init.headers);
    const client = form.get('client_id') ?? sharedClient;
    tokenRequests.push({grant:form.get('grant_type'),client,secret:form.has('client_secret') || headers.has('authorization')});
    if (form.get('grant_type') === 'refresh_token') {
      const saved = refreshTokens.get(form.get('refresh_token'));
      if (!saved) return Response.json({error:'invalid_grant'},{status:400});
      if (saved.refusal) return Response.json({error:'access_denied',error_description:saved.refusal},{status:403});
      const rotated = randomUUID();
      refreshTokens.delete(form.get('refresh_token')); refreshTokens.set(rotated,saved);
      return Response.json({token_type:'Bearer',access_token:await sign(saved.claims,audience,saved.sub),refresh_token:rotated});
    }
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),query.get('code_challenge'));
    const refresh = randomUUID();
    refreshTokens.set(refresh,issue);
    return Response.json({token_type:'Bearer',access_token:await sign(issue.claims,audience,issue.sub),
      id_token:await sign({nonce:query.get('nonce'),auth_time:now()},client,issue.sub),refresh_token:refresh});
  });

  const request = (method,path,payload,cookie,headers={origin}) =>
    app.inject({method,url:'/v1/'+path,headers:{...headers,...(cookie?{cookie}:{})},...(payload?{payload}:{})});
  const cookieOf = (response,part) => { const c = response.cookies.find(c=>c.name.endsWith(part)); return c && c.name+'='+c.value; };
  const own = sub => ({sub,claims:{azp:customerClient,[ns+'user_id']:pasofiCustomerId(sub),[ns+'products']:['pasofi'],
    [ns+'roles']:['customer'],[ns+'realm']:'pasofi-customer'}});
  const shared = (sub,stable) => ({sub,claims:{azp:sharedClient,[ns+'user_id']:stable,[ns+'products']:['pasofi'],[ns+'roles']:['customer']}});
  // `ask` is what the page sends about the guest: by default it asks to keep one it knows of.
  // `appeared` is a guest this browser got only while it was signing in.
  async function signIn(provider,{guest,signup=false,openExisting,ask=guest ? {claimGuest:true} : {},flow,appeared}={}) {
    issue = provider;
    const start = await request('POST','onesa/start',{returnTo:'/#account',...ask,...(signup ? {signup:true} : {})},
      [guest,flow].filter(Boolean).join('; ') || undefined);
    assert.equal(start.statusCode,200,start.body);
    query = new URL(start.json().authorizationUrl).searchParams;
    // Keeping a guest means that the provider must check the password again.
    const keeps = ask.leaveGuest === undefined ? ask.claimGuest === true : ask.leaveGuest === false;
    assert.equal(query.get('max_age'),guest && keeps ? '0' : null);
    assert.equal(query.get('prompt'),'login');
    flowCookie = cookieOf(start,'onesa_customer_flow');
    return request('POST','onesa/complete',{code:'synthetic',state:query.get('state'),...(openExisting === undefined ? {} : {openExisting})},
      [appeared ?? guest,flowCookie].filter(Boolean).join('; '));
  }
  const newGuest = async () => {
    process.env.SESSION_CREATION_SECRET = 'DEMO_ONLY_isolated_guest_claim_secret_123456789';
    const created = await request('POST','session',undefined,undefined,{origin,'idempotency-key':randomBytes(32).toString('base64url')});
    assert.equal(created.statusCode,201,created.body);
    return {id:created.json().customerId,cookie:cookieOf(created,'demo_session')};
  };
  /** Until a request waits in the database for a lock that somebody else holds. */
  const waiting = async statement => {
    for (let tries = 0; tries < 200; tries++) {
      if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1",[statement+'%'])).rowCount) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('the two requests did not meet');
  };
  const mappings = async () => Number((await db.query('SELECT count(*) FROM customer_onesa_identities WHERE subject::text=ANY($1)',[[...people].filter(Boolean)])).rows[0].count);

  // An account made with the shared Onesa login before the change.
  const legacyStable = randomUUID();
  const legacySignIn = await signIn(shared('auth0|'+randomUUID(),legacyStable));
  assert.equal(legacySignIn.statusCode,200,legacySignIn.body);
  assert.equal(query.get('client_id'),sharedClient);
  assert.equal(query.get('connection'),null);
  const legacyCustomer = legacySignIn.json().customerId, legacyCookie = cookieOf(legacySignIn,'demo_session');

  Object.assign(process.env,{PASOFI_ONESA_CUSTOMER_CLIENT_ID:customerClient,PASOFI_ONESA_CUSTOMER_CONNECTION:'pasofi-customers',
    PASOFI_ONESA_MANAGEMENT_ORIGIN:management});
  await rebuild();

  await t.test('apps are pointed at PasoFi\'s own login', async () => {
    const native = (await request('GET','onesa/availability')).json().native;
    assert.equal(native.ios,customerClient);
    assert.equal(native.android,customerClient);
    assert.equal(native.connection,'pasofi-customers');
  });

  await t.test('a half-configured or unsafe customer login does not start', async () => {
    for (const [key,value] of [['PASOFI_ONESA_CUSTOMER_CONNECTION',''],['PASOFI_ONESA_CUSTOMER_CLIENT_ID',sharedClient],
      ['PASOFI_ONESA_CUSTOMER_CONNECTION','pasofi customers'],['PASOFI_ONESA_CUSTOMER_CLIENT_ID','short']]) {
      const saved = process.env[key];
      process.env[key] = value;
      assert.equal(configureOnesaCustomer(true,()=>true),null,key+'='+value);
      process.env[key] = saved;
    }
    process.env.PASOFI_ONESA_MANAGEMENT_ORIGIN = 'https://auth.onesa.eu';
    assert.equal(configureOnesaCustomer(true,()=>true).closureAvailable,false,'the Management API is never called on the sign-in domain');
    process.env.PASOFI_ONESA_MANAGEMENT_ORIGIN = management;
  });

  await t.test('the shared-login account keeps its session but closes where it was made', async () => {
    const session = await request('GET','session',undefined,legacyCookie);
    assert.equal(session.statusCode,200,session.body);
    assert.equal(session.json().customerId,legacyCustomer);
    assert.deepEqual((await request('GET','recovery/status',undefined,legacyCookie)).json(),
      {configured:false,authentication:'onesa',closure:'onesa-account'});
    const refused = await request('POST','onesa/close-account',{confirm:'delete-account'},legacyCookie);
    assert.equal(refused.statusCode,409,refused.body);
    assert.deepEqual(refused.json(),{error:'closure_unavailable'});
    assert.equal(managementCalls.length,0,'a shared-login account is never sent to the Management API');
    assert.equal((await request('GET','session',undefined,legacyCookie)).statusCode,200);
  });

  const subject = 'auth0|' + randomBytes(12).toString('hex');
  let customer, customerCookie;
  await t.test('PasoFi\'s own login signs in with its public client and its own namespace', async () => {
    const before = tokenRequests.length;
    const signedIn = await signIn(own(subject));
    assert.equal(signedIn.statusCode,200,signedIn.body);
    assert.equal(query.get('client_id'),customerClient);
    assert.equal(query.get('connection'),'pasofi-customers');
    assert.equal(query.get('acr_values'),'urn:onesa:authentication:pasofi-customer');
    assert.deepEqual(tokenRequests.slice(before),[{grant:'authorization_code',client:customerClient,secret:false}]);
    customer = signedIn.json().customerId;
    customerCookie = cookieOf(signedIn,'demo_session');
    assert.notEqual(customer,legacyCustomer);
    const mapped = await db.query('SELECT issuer,subject FROM customer_onesa_identities WHERE customer_id=$1',[customer]);
    assert.deepEqual(mapped.rows,[{issuer:issuer+'#pasofi-customer',subject:pasofiCustomerId(subject)}]);
    assert.deepEqual((await request('GET','session',undefined,customerCookie)).json(),
      {customerId:customer,guest:false,email:'customer@example.invalid'});
    assert.deepEqual((await request('GET','recovery/status',undefined,customerCookie)).json(),
      {configured:false,authentication:'onesa',closure:'in-app',recoveryKey:'available'});
    const again = await signIn(own(subject));
    assert.equal(again.json().customerId,customer,'the same login opens the same account');
  });

  await t.test('signing up with PasoFi\'s own login keeps a guest\'s purchases; an existing account is only opened', async () => {
    const guest = await newGuest(), newSubject = 'auth0|' + randomBytes(12).toString('hex');
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    try {
      const signedUp = await signIn(own(newSubject),{guest:guest.cookie,signup:true});
      assert.equal(signedUp.statusCode,200,signedUp.body);
      assert.equal(query.get('client_id'),customerClient);
      assert.equal(query.get('connection'),'pasofi-customers');
      assert.equal(query.get('screen_hint'),'signup');
      assert.equal(query.get('max_age'),'0');
      assert.equal(signedUp.json().customerId,guest.id);
      const mapped = await db.query('SELECT issuer,subject FROM customer_onesa_identities WHERE customer_id=$1',[guest.id]);
      assert.deepEqual(mapped.rows,[{issuer:issuer+'#pasofi-customer',subject:pasofiCustomerId(newSubject)}]);
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
    const later = await newGuest();
    const review = await signIn(own(newSubject),{guest:later.cookie});
    assert.equal(review.statusCode,409,review.body);
    assert.deepEqual(review.json(),{error:'guest_transfer_requires_review'});
    const opened = await signIn(own(newSubject),{guest:later.cookie,openExisting:true});
    assert.equal(opened.statusCode,200,opened.body);
    assert.equal(opened.json().customerId,guest.id);
    assert.deepEqual((await request('GET','session',undefined,later.cookie)).json(),{customerId:later.id,guest:true},'the later guest is left as it was');
  });

  await t.test('a page that could not check the guest still keeps it; only leaving it opens the account of this login', async () => {
    const mapped = async id => (await db.query('SELECT issuer,subject FROM customer_onesa_identities WHERE customer_id=$1',[id])).rows;
    const guestRows = async id => (await db.query('SELECT * FROM customer_sessions WHERE customer_id=$1 ORDER BY token_hash',[id])).rows;
    const first = await newGuest(), login = 'auth0|' + randomBytes(12).toString('hex');
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    try {
      const signedUp = await signIn(own(login),{guest:first.cookie,ask:{leaveGuest:false},signup:true});
      assert.equal(signedUp.statusCode,200,signedUp.body);
      assert.equal(signedUp.json().customerId,first.id,'the new login becomes the guest that bought here');
      assert.deepEqual(await mapped(first.id),[{issuer:issuer+'#pasofi-customer',subject:pasofiCustomerId(login)}]);
      assert.equal((await request('GET','session',undefined,first.cookie)).statusCode,401);
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
    // The same browser buys again as a guest, then signs in with that login: "Sign in anyway" is the only way on.
    const later = await newGuest(), before = await guestRows(later.id), count = await mappings();
    const review = await signIn(own(login),{guest:later.cookie,ask:{leaveGuest:false}});
    assert.equal(review.statusCode,409,review.body);
    assert.deepEqual(review.json(),{error:'guest_transfer_requires_review'});
    assert.equal(cookieOf(review,'demo_session'),undefined,'a refusal sets no session');
    assert.deepEqual((await request('GET','session',undefined,later.cookie)).json(),{customerId:later.id,guest:true});
    const anyway = await signIn(own(login),{guest:later.cookie,ask:{leaveGuest:true},flow:flowCookie});
    assert.equal(anyway.statusCode,200,anyway.body);
    assert.equal(anyway.json().customerId,first.id);
    assert.equal(query.get('client_id'),customerClient);
    assert.equal(query.get('connection'),'pasofi-customers');
    assert.deepEqual((await request('GET','session',undefined,cookieOf(anyway,'demo_session'))).json(),
      {customerId:first.id,guest:false,email:'customer@example.invalid'});
    assert.deepEqual(await guestRows(later.id),before,'the guest session row is untouched');
    assert.deepEqual(await mapped(later.id),[]);
    // The website from before leaveGuest sends neither, and its "Open my PasoFi account" must not end in a 409 again.
    const older = await signIn(own(login),{guest:later.cookie,ask:{},flow:flowCookie});
    assert.equal(older.statusCode,200,older.body);
    assert.equal(older.json().customerId,first.id);
    assert.deepEqual(await guestRows(later.id),before);
    // The purchase came after this sign-in had started: it stays with the guest and nothing is sent to the provider.
    const exchanges = tokenRequests.length;
    for (const openExisting of [undefined,true]) {
      const late = await signIn(own(login),{ask:{leaveGuest:false},appeared:later.cookie,openExisting});
      assert.equal(late.statusCode,409,late.body);
      assert.deepEqual(late.json(),{error:'guest_session_changed'});
      assert.equal(cookieOf(late,'demo_session'),undefined,'a refusal sets no session');
    }
    assert.equal(tokenRequests.length,exchanges);
    assert.deepEqual(await guestRows(later.id),before);
    assert.equal(await mappings(),count,'no account is created or linked');
    // A login nobody has used yet gets an account of its own, not the guest that was left.
    const unknown = 'auth0|' + randomBytes(12).toString('hex');
    const separate = await signIn(own(unknown),{guest:later.cookie,ask:{leaveGuest:true}});
    assert.equal(separate.statusCode,200,separate.body);
    assert.ok(![first.id,later.id,customer].includes(separate.json().customerId));
    assert.deepEqual(await mapped(separate.json().customerId),[{issuer:issuer+'#pasofi-customer',subject:pasofiCustomerId(unknown)}]);
    assert.deepEqual(await mapped(later.id),[]);
    assert.deepEqual(await guestRows(later.id),before);
    assert.deepEqual((await request('GET','session',undefined,later.cookie)).json(),{customerId:later.id,guest:true});
  });

  await t.test('only a genuine PasoFi customer token opens a PasoFi-login account', async () => {
    const count = await mappings();
    const forged = [
      {sub:subject,claims:{...own(subject).claims,[ns+'realm']:undefined}},
      {sub:subject,claims:{...own(subject).claims,[ns+'user_id']:randomUUID()}},
      {sub:subject,claims:{...own(subject).claims,[ns+'roles']:['customer','admin']}},
      {sub:subject,claims:{...own(subject).claims,[ns+'realm']:'onesa'}},
      {sub:subject,claims:{...own(subject).claims,azp:sharedClient}},
      shared('auth0|'+randomUUID(),randomUUID()),
    ];
    for (const provider of forged) {
      const refused = await signIn(provider);
      assert.equal(refused.statusCode,401,JSON.stringify(provider.claims)+' '+refused.body);
      assert.deepEqual(refused.json(),{error:'onesa_sign_in_rejected'});
    }
    assert.equal(await mappings(),count);
    await rebuild();
    const native = await request('POST','onesa/native-session',{platform:'ios',accessToken:await sign(own(subject).claims,audience,subject)});
    assert.equal(native.statusCode,200,native.body);
    assert.equal(native.json().customerId,customer,'the app reaches the same account');
    const staffToken = await request('POST','onesa/native-session',{platform:'android',
      accessToken:await sign({...own(subject).claims,[ns+'roles']:['admin']},audience,subject)});
    assert.equal(staffToken.statusCode,401,staffToken.body);
  });

  await t.test('a signed-in customer can make a recovery key, and it opens only their account', async () => {
    const status = async cookie => (await request('GET','recovery/status',undefined,cookie)).json();
    const useKey = saved => request('POST','recovery',{accountReference:saved.accountReference,recoveryKey:saved.recoveryKey});
    const guest = await newGuest(), login = 'auth0|' + randomBytes(12).toString('hex');
    // Older apps let a guest make a key. It must never open the account that guest becomes.
    const guestMade = await request('POST','recovery/setup',undefined,guest.cookie);
    assert.equal(guestMade.statusCode,201,guestMade.body);
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    let member;
    try {
      const signedUp = await signIn(own(login),{guest:guest.cookie,signup:true});
      assert.equal(signedUp.statusCode,200,signedUp.body);
      assert.equal(signedUp.json().customerId,guest.id);
      member = cookieOf(signedUp,'demo_session');
      // The same guest in another window, which used the same voucher code, learns that an account holds the bundle now.
      for (const path of ['session','session?restore=1']) {
        const other = await request('GET',path,undefined,guest.cookie);
        assert.equal(other.statusCode,401,other.body);
        assert.deepEqual(other.json(),{error:'onesa_sign_in_required',guest:true},path);
      }
    } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
    const stale = await useKey(guestMade.json());
    assert.equal(stale.statusCode,409,stale.body);
    assert.deepEqual(stale.json(),{error:'onesa_sign_in_required'});
    assert.equal(stale.cookies.length,0,'a refusal sets no session');
    assert.deepEqual(await status(member),{configured:false,authentication:'onesa',closure:'in-app',recoveryKey:'available'});

    assert.equal((await request('POST','recovery/setup',undefined,member,{})).statusCode,403,'only PasoFi pages can ask');
    const made = await request('POST','recovery/setup',undefined,member);
    assert.equal(made.statusCode,201,made.body);
    assert.equal(made.headers['cache-control'],'no-store');
    const first = made.json();
    assert.match(first.accountReference,/^[A-Za-z0-9_-]{14}$/);
    assert.match(first.recoveryKey,/^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(first.accountReference,guestMade.json().accountReference);
    assert.equal((await useKey(guestMade.json())).statusCode,401,'the key from before the account is gone');
    assert.deepEqual(await status(member),{configured:true,accountReference:first.accountReference,version:1,
      authentication:'onesa',closure:'in-app',recoveryKey:'available'});
    assert.equal((await request('POST','recovery/setup',undefined,member)).statusCode,409,'a second key replaces the first only on request');
    const stored = (await db.query('SELECT * FROM customer_recovery WHERE customer_id=$1',[guest.id])).rows[0];
    assert.ok(!JSON.stringify(stored).includes(first.recoveryKey),'the key itself is never stored');

    // Another browser opens the account with the key, without the email and password.
    const opened = await useKey(first);
    assert.equal(opened.statusCode,200,opened.body);
    assert.equal(opened.json().customerId,guest.id);
    const byKey = cookieOf(opened,'demo_session');
    assert.deepEqual((await request('GET','session',undefined,byKey)).json(),{customerId:guest.id,guest:false},'it is the account, not a guest');
    assert.deepEqual(await status(byKey),{configured:true,accountReference:first.accountReference,version:1,
      authentication:'onesa',closure:'in-app',recoveryKey:'sign-in-required'});
    // Whoever holds only the key cannot take the account over, delete it or pass it on.
    for (const [path,payload] of [['recovery/rotate',{expectedVersion:1}],['recovery/setup'],['handoff',{}]]) {
      const refused = await request('POST',path,payload,byKey);
      assert.equal(refused.statusCode,409,path+' '+refused.body);
      assert.deepEqual(refused.json(),{error:'onesa_sign_in_required'});
    }
    const calls = managementCalls.length;
    const deletion = await request('POST','onesa/close-account',{confirm:'delete-account'},byKey);
    assert.equal(deletion.statusCode,401,deletion.body);
    assert.deepEqual(deletion.json(),{error:'not_authenticated'});
    assert.equal(managementCalls.length,calls,'nothing reaches the provider');
    assert.equal((await db.query('SELECT 1 FROM customer_account_closures WHERE customer_id=$1',[guest.id])).rowCount,0);
    // The session is not stretched past its 30 days by visiting, unlike a guest's.
    const until = async () => (await db.query('SELECT expires_at FROM customer_sessions WHERE token_hash=$1',[createHash('sha256').update(byKey.split('=')[1]).digest()])).rows[0].expires_at.getTime();
    const before = await until();
    assert.deepEqual((await request('POST','session',undefined,byKey)).json(),{customerId:guest.id});
    assert.equal(await until(),before);

    // Replacing the key ends the old key and every session opened with it, and nothing else.
    const replaced = await request('POST','recovery/rotate',{expectedVersion:1},member);
    assert.equal(replaced.statusCode,200,replaced.body);
    assert.match(replaced.json().accountReference,/^[A-Za-z0-9_-]{14}$/);
    assert.notEqual(replaced.json().accountReference,first.accountReference,'tries with the old reference cannot block the new key');
    assert.equal((await useKey(first)).statusCode,401);
    const ended = await request('GET','session',undefined,byKey);
    assert.equal(ended.statusCode,401,ended.body);
    assert.equal(ended.json().error,'onesa_sign_in_required','it does not turn into a new guest');
    assert.equal((await request('POST','session',undefined,byKey,{origin,'idempotency-key':randomBytes(32).toString('base64url')})).statusCode,401);
    assert.equal((await request('GET','session',undefined,member)).statusCode,200);
    assert.equal((await request('POST','recovery/rotate',{expectedVersion:1},member)).statusCode,409,'an old page cannot replace a newer key');

    // An account that is being opened with the old key at that very moment is signed out too.
    await rebuild();
    const holder = await db.connect();
    let opening, replacing;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM customers WHERE id=$1 FOR UPDATE',[guest.id]);
      opening = useKey(replaced.json()); await waiting('INSERT INTO customer_sessions');
      replacing = request('POST','recovery/rotate',{expectedVersion:2},member); await waiting('UPDATE customer_recovery');
    } finally { await holder.query('ROLLBACK'); holder.release(); }
    const meanwhile = await opening, again = await replacing;
    assert.equal(meanwhile.statusCode,200,meanwhile.body);
    assert.equal(again.statusCode,200,again.body);
    assert.equal((await request('GET','session',undefined,cookieOf(meanwhile,'demo_session'))).statusCode,401,'the old key leaves no session behind');

    // A database connection lost while a key is replaced fails that request, not the service, and changes nothing.
    await rebuild();
    const blocker = await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM customer_recovery WHERE customer_id=$1 FOR UPDATE',[guest.id]);
      const interrupted = request('POST','recovery/rotate',{expectedVersion:3},member); await waiting('UPDATE customer_recovery');
      await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE customer_recovery%'");
      assert.equal((await interrupted).statusCode,503);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    assert.equal((await status(member)).version,3);

    // Signing out ends the session opened with the key.
    await rebuild();
    const second = again.json(), later = cookieOf(await useKey(second),'demo_session');
    assert.equal((await request('GET','session',undefined,later)).statusCode,200);
    assert.ok([200,204].includes((await request('DELETE','session',undefined,later)).statusCode));
    assert.equal((await request('GET','session',undefined,later)).statusCode,401);

    // Deleting the account ends the key and every session opened with it.
    const last = cookieOf(await useKey(second),'demo_session');
    users.set(login,'pasofi-customers');
    const closed = await request('POST','onesa/close-account',{confirm:'delete-account'},member);
    assert.equal(closed.statusCode,200,closed.body);
    assert.equal((await request('GET','session',undefined,last)).statusCode,401);
    assert.equal((await useKey(second)).statusCode,401,'a deleted account cannot be reopened');
    // Not even with a key that was still being made while the account was deleted.
    const late = {accountReference:randomBytes(10).toString('base64url'),recoveryKey:randomBytes(32).toString('base64url')};
    await db.query('UPDATE customer_recovery SET account_reference=$2,key_hash=$3 WHERE customer_id=$1',[guest.id,late.accountReference,createHash('sha256').update(late.recoveryKey).digest()]);
    const refused = await useKey(late);
    assert.equal(refused.statusCode,401,refused.body);
    assert.equal(refused.cookies.length,0);
  });

  await t.test('an account of the shared Onesa login has no recovery key', async () => {
    await rebuild();
    const made = await request('POST','recovery/setup',undefined,legacyCookie);
    assert.equal(made.statusCode,409,made.body);
    assert.deepEqual(made.json(),{error:'onesa_sign_in_required'});
    // Not even one written by mistake opens it, nor does a session marked as opened with one.
    const key = randomBytes(32).toString('base64url'), reference = randomBytes(10).toString('base64url'), token = randomBytes(32).toString('base64url');
    const sha = value => createHash('sha256').update(value).digest();
    await db.query('INSERT INTO customer_recovery(customer_id,account_reference,key_hash,member) VALUES($1,$2,$3,true)',[legacyCustomer,reference,sha(key)]);
    await db.query("INSERT INTO customer_sessions(token_hash,customer_id,expires_at,recovered) VALUES($1,$2,now()+interval '1 hour',true)",[sha(token),legacyCustomer]);
    const refused = await request('POST','recovery',{accountReference:reference,recoveryKey:key});
    assert.equal(refused.statusCode,409,refused.body);
    assert.equal((await request('GET','session',undefined,'pamofi_demo_session='+token)).statusCode,401);
    await db.query('DELETE FROM customer_recovery WHERE customer_id=$1',[legacyCustomer]);
    await db.query('DELETE FROM customer_sessions WHERE customer_id=$1 AND recovered',[legacyCustomer]);
  });

  await t.test('a staff account on PasoFi\'s own login is sent to the staff sign-in', async () => {
    const count = await mappings();
    const sessions = async () => Number((await db.query('SELECT count(*) FROM customer_onesa_sessions s JOIN customer_onesa_identities i USING (customer_id) WHERE i.subject::text=ANY($1)',[[...people].filter(Boolean)])).rows[0].count);
    const before = await sessions();
    const staffSubject = 'auth0|' + randomUUID();
    const staff = (roles,extra={}) => ({sub:staffSubject,claims:{azp:customerClient,[ns+'user_id']:randomUUID(),[ns+'products']:['pasofi'],
      [ns+'roles']:roles,...extra}});
    for (const provider of [staff(['admin'],{[ns+'mfa_time']:now()}),staff(['administrator']),staff(['agent']),staff(['support'])]) {
      const sent = await signIn(provider);
      assert.equal(sent.statusCode,403,JSON.stringify(provider.claims)+' '+sent.body);
      assert.deepEqual(sent.json(),{error:'staff_sign_in_required'});
      assert.equal(sent.cookies.some(cookie=>cookie.name.endsWith('demo_session')),false,'no customer session is set');
    }
    // A guest in the same browser is neither claimed by a staff account nor ended by the refusal.
    const guest = await newGuest();
    for (const ask of [{},{claimGuest:true},{leaveGuest:false},{leaveGuest:true}]) {
      const sent = await signIn(staff(['agent']),{guest:guest.cookie,ask});
      assert.equal(sent.statusCode,403,JSON.stringify(ask)+' '+sent.body);
      assert.deepEqual(sent.json(),{error:'staff_sign_in_required'});
      assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true});
    }
    const native = await request('POST','onesa/native-session',{platform:'android',accessToken:await sign(staff(['agent']).claims,audience,staffSubject)});
    assert.equal(native.statusCode,403,native.body);
    assert.deepEqual(native.json(),{error:'staff_sign_in_required'});
    assert.equal(await mappings(),count,'no customer account is created');
    assert.equal(await sessions(),before,'no customer session is stored');
    // Anything else that is not a PasoFi customer stays an ordinary refusal.
    for (const provider of [staff(['agent'],{azp:sharedClient}),staff([]),staff(['customer'])]) {
      const refused = await signIn(provider);
      assert.equal(refused.statusCode,401,JSON.stringify(provider.claims)+' '+refused.body);
      assert.deepEqual(refused.json(),{error:'onesa_sign_in_rejected'});
    }
  });

  await t.test('renewal uses PasoFi\'s public client without a secret', async () => {
    await db.query(`UPDATE onesa_session_renewals SET access_expires_at=now() WHERE id=
      (SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1)`,[createHash('sha256').update(customerCookie.split('=')[1]).digest()]);
    const before = tokenRequests.length;
    assert.equal((await request('GET','session',undefined,customerCookie)).statusCode,200);
    assert.deepEqual(tokenRequests.slice(before),[{grant:'refresh_token',client:customerClient,secret:false}]);
  });

  await t.test('a customer waiting for verification can ask for a new email', async () => {
    await rebuild();
    const waiting = 'auth0|' + randomBytes(12).toString('hex');
    accounts.push({email:'waiting@example.invalid',user_id:waiting,connection:'pasofi-customers',verified:false},
      {email:'done@example.invalid',user_id:'auth0|'+randomBytes(12).toString('hex'),connection:'pasofi-customers',verified:true},
      {email:'staff@example.invalid',user_id:'auth0|'+randomBytes(12).toString('hex'),connection:'Username-Password-Authentication',verified:false});
    const ask = (email,headers) => request('POST','onesa/verification-email',{email},undefined,headers);
    // The email follows the answer in the background, so wait for it, then a little longer for one too many.
    const settled = async () => {
      for (const end=Date.now()+5000; !verificationJobs.length && Date.now()<end;) await new Promise(resolve=>setTimeout(resolve,20));
      await new Promise(resolve=>setTimeout(resolve,150));
    };
    // Every address gets the same answer: it never tells whether an account exists.
    for (const email of [' Waiting@Example.invalid ','done@example.invalid','staff@example.invalid','nobody@example.invalid']) {
      const asked = await ask(email);
      assert.equal(asked.statusCode,202,asked.body);
      assert.deepEqual(asked.json(),{accepted:true});
      assert.equal(asked.headers['cache-control'],'no-store');
    }
    await settled();
    assert.deepEqual(verificationJobs,[{user_id:waiting,client_id:customerClient,identity:{user_id:waiting.slice(6),provider:'auth0'}}],
      'only the unverified PasoFi-login account gets an email, branded for PasoFi');
    assert.equal((await ask('waiting@example.invalid')).statusCode,202);
    await settled();
    assert.equal(verificationJobs.length,1,'one email per address every ten minutes');
    assert.equal((await ask('not-an-email')).statusCode,400);
    assert.equal((await request('POST','onesa/verification-email',{email:'waiting@example.invalid',extra:true})).statusCode,400);
    assert.equal((await ask('waiting@example.invalid',{})).statusCode,403,'only PasoFi pages can ask');
  });

  await t.test('asking again works at once if the provider could not send the email', async () => {
    await rebuild();
    const settled = async done => {
      for (const end=Date.now()+5000; !done() && Date.now()<end;) await new Promise(resolve=>setTimeout(resolve,20));
      await new Promise(resolve=>setTimeout(resolve,150));
    };
    // The provider fails at each of its three steps in turn: access, finding the login, and sending.
    for (const [step,call] of [['access','POST /oauth/token'],['login','GET /api/v2/users-by-email'],['email','POST /api/v2/jobs/verification-email']]) {
      const email = step+'.outage@example.invalid', login = 'auth0|' + randomBytes(12).toString('hex');
      accounts.push({email,user_id:login,connection:'pasofi-customers',verified:false});
      const ask = async () => assert.equal((await request('POST','onesa/verification-email',{email})).statusCode,202);
      const calls = managementCalls.length, sent = verificationJobs.length;
      if (step === 'email') jobsDown = true; else managementDown = true;
      try { await ask(); await settled(()=>managementCalls.slice(calls).some(made=>made.startsWith(call))); }
      finally { managementDown = jobsDown = false; }
      assert.ok(managementCalls.at(-1).startsWith(call),step+' failed');
      assert.equal(verificationJobs.length,sent);
      await ask(); await settled(()=>verificationJobs.length>sent);
      assert.deepEqual(verificationJobs.slice(sent).map(job=>job.user_id),[login],'the next request sends it: '+step);
      await ask(); await settled(()=>true);
      assert.equal(verificationJobs.length,sent+1,'then it is one email every ten minutes again');
    }
  });

  // The provider's rule lets a new customer in for the first days before the
  // email is confirmed, and marks that in the signed token.
  const waitingFor = (sub,address) => {
    const provider = own(sub);
    provider.claims[ns+'email_confirmed'] = false;
    profiles.set(sub,{email:address,email_verified:false});
    return provider;
  };
  // Whatever the provider says next is learned at the next renewal.
  const renewNow = cookie => db.query(`UPDATE onesa_session_renewals SET access_expires_at=now() WHERE id=
    (SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1)`,[createHash('sha256').update(cookie.split('=')[1]).digest()]);
  const session = async cookie => (await request('GET','session',undefined,cookie)).json();
  const status = async cookie => (await request('GET','recovery/status',undefined,cookie)).json();

  await t.test('a customer who has not confirmed the email yet is reminded, and the address proves nothing', async () => {
    await rebuild();
    const login = 'auth0|' + randomBytes(12).toString('hex'), address = 'new.customer@example.invalid';
    // Somebody else already has a confirmed account with the very same address.
    const owner = 'auth0|' + randomBytes(12).toString('hex');
    profiles.set(owner,{email:address,email_verified:true});
    const ownerCookie = cookieOf(await signIn(own(owner)),'demo_session'), ownerId = (await session(ownerCookie)).customerId;
    const provider = waitingFor(login,address), guest = await newGuest();
    process.env.PASOFI_ONESA_DIRECT_SIGNUP = 'true';
    let signedUp;
    try { signedUp = await signIn(provider,{guest:guest.cookie,signup:true}); } finally { delete process.env.PASOFI_ONESA_DIRECT_SIGNUP; }
    assert.equal(signedUp.statusCode,200,signedUp.body);
    const cookie = cookieOf(signedUp,'demo_session');
    assert.equal(signedUp.json().customerId,guest.id,'purchases made before signing up are kept');
    assert.notEqual(guest.id,ownerId,'the address never finds or joins an account');
    assert.deepEqual(await session(cookie),{customerId:guest.id,guest:false,unconfirmedEmail:address},'the address is not given as the account email');
    assert.deepEqual(await session(ownerCookie),{customerId:ownerId,guest:false,email:address});
    const inApp = await request('POST','onesa/native-session',{platform:'android',accessToken:await sign(provider.claims,audience,login)});
    assert.equal(inApp.json().customerId,guest.id,inApp.body);
    assert.deepEqual(await session(cookieOf(inApp,'demo_session')),{customerId:guest.id,guest:false,unconfirmedEmail:address},'the app is told the same');
    const internal = await new SignJWT({scope:'identity:resolve'}).setProtectedHeader({alg:'HS256'}).setIssuer('prepaid-access').setSubject('prepaid-access')
      .setAudience('identity').setIssuedAt().setExpirationTime('15s').sign(new TextEncoder().encode(process.env.INTERNAL_IDENTITY_SECRET = 'test_only_unconfirmed_internal_secret_0123456789'));
    assert.deepEqual((await app.inject({url:'/internal/v1/session',headers:{cookie,authorization:'Bearer '+internal}})).json(),{customerId:guest.id,guest:false},
      'the shop learns no address');

    // No recovery key yet: it would outlive the days allowed for confirming.
    assert.deepEqual(await status(cookie),{configured:false,authentication:'onesa',closure:'in-app'});
    for (const [path,payload] of [['recovery/setup'],['recovery/rotate',{expectedVersion:1}]]) {
      const refused = await request('POST',path,payload,cookie);
      assert.equal(refused.statusCode,409,refused.body);
      assert.deepEqual(refused.json(),{error:'email_confirmation_required'});
    }
    assert.equal((await db.query('SELECT 1 FROM customer_recovery WHERE customer_id=$1',[guest.id])).rowCount,0);

    // The button on the reminder uses the same request as the sign-in return page.
    accounts.push({email:address,user_id:login,connection:'pasofi-customers',verified:false});
    const sent = verificationJobs.length;
    const asked = await request('POST','onesa/verification-email',{email:(await session(cookie)).unconfirmedEmail},cookie);
    assert.equal(asked.statusCode,202,asked.body);
    for (const end=Date.now()+5000; verificationJobs.length===sent && Date.now()<end;) await new Promise(resolve=>setTimeout(resolve,20));
    assert.deepEqual(verificationJobs.slice(sent),[{user_id:login,client_id:customerClient,identity:{user_id:login.slice(6),provider:'auth0'}}]);
    assert.equal((await session(cookie)).unconfirmedEmail,address,'asking for an email changes nothing about the session');

    // An unclear answer is neither a confirmed address nor a reminder.
    for (const email_verified of [undefined,'true','false',null]) {
      profiles.set(login,{email:address,email_verified});
      assert.deepEqual(await session(cookie),{customerId:guest.id,guest:false},String(email_verified));
    }
    // Confirming ends the reminder on the next read, and the key follows at the next renewal, without a new sign-in.
    profiles.set(login,{email:address,email_verified:true});
    assert.deepEqual(await session(cookie),{customerId:guest.id,guest:false,email:address});
    delete provider.claims[ns+'email_confirmed'];
    await renewNow(cookie);
    assert.equal((await status(cookie)).recoveryKey,'available');
    assert.equal((await request('POST','recovery/setup',undefined,cookie)).statusCode,201);
    // The shared Onesa login asks for the confirmation first, so it never gets a reminder.
    profiles.set((await db.query('SELECT provider_subject FROM onesa_session_renewals r JOIN customer_onesa_sessions s ON s.renewal_id=r.id WHERE s.customer_id=$1',[legacyCustomer])).rows[0].provider_subject,
      {email:address,email_verified:false});
    assert.deepEqual(await session(legacyCookie),{customerId:legacyCustomer,guest:false});
  });

  await t.test('an unconfirmed customer can delete the account', async () => {
    await rebuild();
    const login = 'auth0|' + randomBytes(12).toString('hex');
    const cookie = cookieOf(await signIn(waitingFor(login,'leaving@example.invalid')),'demo_session');
    users.set(login,'pasofi-customers');
    const closed = await request('POST','onesa/close-account',{confirm:'delete-account'},cookie);
    assert.equal(closed.statusCode,200,closed.body);
    assert.equal(closed.json().loginRemoved,true);
    assert.equal(users.has(login),false);
    assert.equal((await request('GET','session',undefined,cookie)).statusCode,401);
  });

  await t.test('once the days for confirming are over, the session ends at its next renewal', async () => {
    await rebuild();
    const login = 'auth0|' + randomBytes(12).toString('hex'), provider = waitingFor(login,'late@example.invalid');
    const cookie = cookieOf(await signIn(provider),'demo_session'), id = (await session(cookie)).customerId;
    provider.refusal = 'PasoFi email verification is required.';
    assert.equal((await request('GET','session',undefined,cookie)).statusCode,200,'the current token still counts, at most five minutes');
    await renewNow(cookie);
    const ended = await request('GET','session',undefined,cookie);
    assert.equal(ended.statusCode,401,ended.body);
    assert.deepEqual(ended.json(),{error:'onesa_sign_in_required'},'the customer is asked to sign in and is not turned into a guest');
    assert.equal((await request('POST','session',undefined,cookie,{origin,'idempotency-key':randomBytes(32).toString('base64url')})).statusCode,401);
    // After confirming, the same login opens the same account with everything in it.
    delete provider.refusal; delete provider.claims[ns+'email_confirmed'];
    profiles.set(login,{email:'late@example.invalid',email_verified:true});
    const back = await signIn(provider);
    assert.equal(back.statusCode,200,back.body);
    assert.equal(back.json().customerId,id);
    assert.equal((await session(cookieOf(back,'demo_session'))).email,'late@example.invalid');
  });

  // What happened so far moves an hour into the past, so that a reset "now" clearly comes after it.
  const later = async id => {
    await db.query("UPDATE customer_onesa_sessions SET created_at=created_at-interval '1 hour' WHERE customer_id=$1",[id]);
    await db.query("UPDATE customer_recovery SET updated_at=updated_at-interval '1 hour' WHERE customer_id=$1",[id]);
  };
  const ended = async (cookie,message) => {
    const answer = await request('GET','session',undefined,cookie);
    assert.equal(answer.statusCode,401,message ?? answer.body);
    assert.deepEqual(answer.json(),{error:'onesa_sign_in_required'});
    assert.equal((await request('POST','recovery/setup',undefined,cookie)).statusCode,401,'no key can be made on the way out');
  };
  /** Resetting the password confirms the address too. The provider still renews every earlier sign-in. */
  const reset = (provider,address) => {
    delete provider.claims[ns+'email_confirmed'];
    provider.claims[ns+'password_time'] = now();
    profiles.set(provider.sub,{email:address,email_verified:true});
  };

  await t.test('a password reset by the address\'s owner ends sign-ins made while the address was unconfirmed', async () => {
    await rebuild();
    const login = 'auth0|' + randomBytes(12).toString('hex'), address = 'somebody.else@example.invalid';
    const stranger = waitingFor(login,address), strangerCookie = cookieOf(await signIn(stranger),'demo_session');
    const id = (await session(strangerCookie)).customerId;
    // The stranger passes the sign-in on to an app as well; it shares the same renewal.
    const code = (await request('POST','handoff',{},strangerCookie)).json().handoffCode;
    await later(id);
    const appCookie = cookieOf(await request('POST','handoff/redeem',{handoffCode:code}),'demo_session');
    assert.equal((await session(appCookie)).customerId,id);
    reset(stranger,address);
    await renewNow(strangerCookie);
    for (const cookie of [strangerCookie,appCookie]) await ended(cookie);
    const left = await db.query("SELECT access_ciphertext,refresh_ciphertext FROM onesa_session_renewals WHERE provider_subject=$1",[login]);
    assert.deepEqual(left.rows,[{access_ciphertext:'',refresh_ciphertext:''}],'the stored credential is discarded');
    // The owner signs in with the new password, and that session goes on renewing.
    const ownerCookie = cookieOf(await signIn(stranger),'demo_session');
    assert.equal((await session(ownerCookie)).email,address);
    await renewNow(ownerCookie);
    assert.equal((await session(ownerCookie)).customerId,id);
    assert.equal((await status(ownerCookie)).recoveryKey,'available');
    // It also holds if the reset did not confirm the address by itself.
    const second = 'auth0|' + randomBytes(12).toString('hex'), again = waitingFor(second,'another@example.invalid');
    const early = cookieOf(await signIn(again),'demo_session');
    await later((await session(early)).customerId);
    again.claims[ns+'password_time'] = now();
    await renewNow(early);
    await ended(early);
  });

  await t.test('it also ends them if the owner had opened the confirmation link first', async () => {
    await rebuild();
    const login = 'auth0|' + randomBytes(12).toString('hex'), address = 'confirmed.first@example.invalid';
    const stranger = waitingFor(login,address), first = cookieOf(await signIn(stranger),'demo_session');
    const id = (await session(first)).customerId;
    // The owner opens the link. From here on the stranger looks like a confirmed customer.
    delete stranger.claims[ns+'email_confirmed'];
    profiles.set(login,{email:address,email_verified:true});
    await renewNow(first);
    assert.equal((await session(first)).email,address);
    const second = cookieOf(await signIn(stranger),'demo_session');
    const key = (await request('POST','recovery/setup',undefined,second)).json();
    const byKey = cookieOf(await request('POST','recovery',key),'demo_session');
    assert.equal((await session(byKey)).customerId,id);
    await later(id);
    reset(stranger,address);
    // Until the earlier sign-ins end, one of them replaces the key once more.
    const replaced = await request('POST','recovery/rotate',{expectedVersion:1},second);
    assert.equal(replaced.statusCode,200,replaced.body);
    const byNewKey = cookieOf(await request('POST','recovery',replaced.json()),'demo_session');
    // The first renewal already takes the key away, with everything opened by it.
    await renewNow(first);
    await ended(first);
    for (const cookie of [byKey,byNewKey]) assert.equal((await request('GET','session',undefined,cookie)).statusCode,401);
    assert.equal((await request('POST','recovery',replaced.json())).statusCode,401);
    const third = await request('POST','recovery/setup',undefined,second);
    assert.equal(third.statusCode,201,third.body);
    // The owner's sign-in ends whatever is left at once, without waiting for a renewal.
    const owner = cookieOf(await signIn(stranger),'demo_session');
    assert.equal((await session(owner)).customerId,id,'the account and what is in it stay');
    await ended(second,'an earlier sign-in must not outlive the owner\'s');
    assert.equal((await request('POST','recovery',third.json())).statusCode,401,'nor may its key');
    assert.deepEqual(await status(owner),{configured:false,authentication:'onesa',closure:'in-app',recoveryKey:'available'});
    // The owner's own key and other devices stay.
    const own = (await request('POST','recovery/setup',undefined,owner)).json();
    const phone = cookieOf(await signIn(stranger),'demo_session');
    for (const cookie of [owner,phone]) { await renewNow(cookie); assert.equal((await session(cookie)).customerId,id); }
    assert.equal((await status(owner)).accountReference,own.accountReference);
    assert.equal((await request('POST','recovery',own)).statusCode,200);
  });

  await t.test('a password reset signs every customer out elsewhere, and nothing else does', async () => {
    await rebuild();
    // The password was changed before this sign-in: nothing ends.
    const third = 'auth0|' + randomBytes(12).toString('hex'), earlier = waitingFor(third,'third@example.invalid');
    earlier.claims[ns+'password_time'] = now() - 3600;
    const kept = cookieOf(await signIn(earlier),'demo_session');
    await renewNow(kept);
    assert.equal((await request('GET','session',undefined,kept)).statusCode,200);
    // A customer who had always been confirmed signs in again after a reset.
    const provider = own('auth0|' + randomBytes(12).toString('hex')), other = own('auth0|' + randomBytes(12).toString('hex'));
    const phone = cookieOf(await signIn(provider),'demo_session'), stranger = cookieOf(await signIn(other),'demo_session');
    const silent = cookieOf(await signIn(provider),'demo_session');
    await later((await session(phone)).customerId); await later((await session(stranger)).customerId);
    provider.claims[ns+'password_time'] = now();
    const laptop = cookieOf(await signIn(provider),'demo_session');
    await ended(phone);
    await renewNow(laptop);
    assert.equal((await request('GET','session',undefined,laptop)).statusCode,200);
    await renewNow(stranger);
    assert.equal((await request('GET','session',undefined,stranger)).statusCode,200,'other accounts are not affected');
    // A browser that asked nothing since stays signed out when its renewal is tidied away. One whose time was simply over was not signed out.
    const stored = async cookie => (await db.query('SELECT renewal_id,revoked_at,expires_at FROM customer_onesa_sessions WHERE token_hash=$1',[createHash('sha256').update(cookie.split('=')[1]).digest()])).rows[0];
    const old = async (cookie,sessionToo) => {
      const {renewal_id:id} = await stored(cookie);
      const end = (await db.query("UPDATE onesa_session_renewals SET expires_at=now()-interval '11 minutes' WHERE id=$1 RETURNING expires_at",[id])).rows[0].expires_at;
      if (sessionToo) await db.query('UPDATE customer_onesa_sessions s SET expires_at=r.expires_at FROM onesa_session_renewals r WHERE r.id=s.renewal_id AND r.id=$1',[id]);
      return end;
    };
    assert.equal((await stored(silent)).revoked_at,null);
    const end = await old(silent); await old(stranger,true);
    await signIn(own('auth0|' + randomBytes(12).toString('hex')));
    const signedOut = await stored(silent), over = await stored(stranger), still = await stored(laptop);
    assert.deepEqual([signedOut.renewal_id,signedOut.revoked_at],[null,end]);
    assert.ok(signedOut.expires_at > new Date());
    assert.deepEqual([over.renewal_id,over.revoked_at],[null,null]);
    assert.ok(still.renewal_id && !still.revoked_at);
  });

  await t.test('a key that is being made while the owner signs in after a reset ends as well', async () => {
    await rebuild();
    const useKey = saved => request('POST','recovery',{accountReference:saved.accountReference,recoveryKey:saved.recoveryKey});
    const hash = cookie => createHash('sha256').update(cookie.split('=')[1]).digest();
    /** Two earlier sign-ins of one customer, and then a password reset. */
    const customerAfterReset = async () => {
      const provider = own('auth0|' + randomBytes(12).toString('hex'));
      let first = cookieOf(await signIn(provider),'demo_session'), second = cookieOf(await signIn(provider),'demo_session');
      const {customerId:id} = await session(first);
      await later(id);
      reset(provider,'customer@example.invalid');
      // `first` is the one that the owner's sign-in reaches first: the order in which the rows are stored.
      const stored = await db.query('SELECT s.token_hash FROM customer_onesa_sessions s JOIN onesa_session_renewals r ON r.id=s.renewal_id WHERE s.customer_id=$1 ORDER BY r.ctid',[id]);
      if (!stored.rows[0].token_hash.equals(hash(first))) [first,second] = [second,first];
      return {provider,first,second,id};
    };
    const held = async (sql,value,meanwhile) => {
      const holder = await db.connect();
      try { await holder.query('BEGIN'); await holder.query(sql,[value]); await meanwhile(); }
      finally { await holder.query('ROLLBACK'); holder.release(); }
    };
    const customerRow = 'SELECT 1 FROM customers WHERE id=$1 FOR UPDATE';
    const setup = cookie => request('POST','recovery/setup',undefined,cookie);
    let owner, key;

    // One earlier sign-in is renewing, so the owner's sign-in waits. The other one makes a key meanwhile.
    const one = await customerAfterReset();
    await held('SELECT 1 FROM onesa_session_renewals WHERE id=(SELECT renewal_id FROM customer_onesa_sessions WHERE token_hash=$1) FOR UPDATE',hash(one.first),async () => {
      owner = signIn(one.provider); await waiting('UPDATE onesa_session_renewals');
      key = setup(one.second); await Promise.race([key,new Promise(resolve=>setTimeout(resolve,3000))]);
    });
    key = await key; owner = await owner;
    assert.equal(key.statusCode,201,key.body);
    assert.equal(owner.statusCode,200,owner.body);
    assert.equal((await useKey(key.json())).statusCode,401,'a key made while the owner was signing in opens nothing');
    assert.equal((await status(cookieOf(owner,'demo_session'))).configured,false);

    // The request for the key came first: the owner's sign-in waits for it and then ends the key.
    const two = await customerAfterReset();
    await held(customerRow,two.id,async () => {
      key = setup(two.second); await waiting('INSERT INTO customer_recovery');
      owner = signIn(two.provider); await waiting('UPDATE onesa_session_renewals');
    });
    key = await key; owner = await owner;
    assert.equal(key.statusCode,201,key.body);
    assert.equal(owner.statusCode,200,owner.body);
    assert.equal((await useKey(key.json())).statusCode,401,'a key requested just before the owner signed in opens nothing');

    // The owner's sign-in came first: the request began with a sign-in that has ended by the time it writes.
    const three = await customerAfterReset();
    let late;
    await held(customerRow,three.id,async () => {
      owner = signIn(three.provider); await waiting('INSERT INTO customer_onesa_sessions');
      late = setup(three.second); await waiting('SELECT 1 FROM onesa_session_renewals');
    });
    late = await late; owner = await owner;
    assert.equal(owner.statusCode,200,owner.body);
    assert.equal(late.statusCode,401,late.body);
    assert.deepEqual(late.json(),{error:'not_authenticated'});
    const newest = cookieOf(owner,'demo_session');
    assert.equal((await status(newest)).configured,false);
    // The owner makes and replaces a key as usual.
    assert.equal((await setup(newest)).statusCode,201);
    const replaced = await request('POST','recovery/rotate',{expectedVersion:1},newest);
    assert.equal(replaced.statusCode,200,replaced.body);
    assert.equal((await useKey(replaced.json())).statusCode,200);
  });

  await t.test('a sign-in handed over to the app after a reset still counts as the earlier one', async () => {
    await rebuild();
    const provider = own('auth0|' + randomBytes(12).toString('hex'));
    const browser = cookieOf(await signIn(provider),'demo_session'), {customerId:id} = await session(browser);
    await later(id);
    reset(provider,'customer@example.invalid');
    // Within the last five minutes of the earlier sign-in it is handed over, and the app makes a key.
    const code = (await request('POST','handoff',{},browser)).json().handoffCode;
    const inApp = cookieOf(await request('POST','handoff/redeem',{handoffCode:code}),'demo_session');
    const made = await request('POST','recovery/setup',undefined,inApp);
    assert.equal(made.statusCode,201,made.body);
    // The sign-in ends at the provider, and its record is cleaned up when somebody else signs in later.
    await db.query(`UPDATE onesa_session_renewals SET expires_at=now()-interval '11 minutes' WHERE provider_subject=$1`,[provider.sub]);
    await signIn(own('auth0|' + randomBytes(12).toString('hex')));
    assert.equal((await db.query('SELECT 1 FROM onesa_session_renewals WHERE provider_subject=$1',[provider.sub])).rowCount,0);
    const owner = await signIn(provider);
    assert.equal(owner.json().customerId,id,owner.body);
    assert.equal((await status(cookieOf(owner,'demo_session'))).configured,false);
    assert.equal((await request('POST','recovery',made.json())).statusCode,401,'the key from before the owner came back opens nothing');
  });

  await t.test('account deletion is refused until it is safe', async () => {
    await rebuild();
    const earlier = managementCalls.length;
    users.set(subject,'pasofi-customers');
    assert.equal((await request('POST','onesa/close-account',{confirm:'delete-account'},customerCookie,{})).statusCode,403);
    assert.equal((await request('POST','onesa/close-account',{confirm:'yes'},customerCookie)).statusCode,400);
    assert.equal((await request('POST','onesa/close-account',{confirm:'delete-account'})).statusCode,401);
    users.set(subject,'Username-Password-Authentication');
    const foreign = await request('POST','onesa/close-account',{confirm:'delete-account'},customerCookie);
    assert.equal(foreign.statusCode,409,foreign.body);
    managementDown = true; users.set(subject,'pasofi-customers');
    const down = await request('POST','onesa/close-account',{confirm:'delete-account'},customerCookie);
    assert.equal(down.statusCode,503,down.body);
    managementDown = false;
    assert.ok(!managementCalls.slice(earlier).some(call=>call.startsWith('DELETE')),'nothing was deleted');
    assert.equal((await db.query('SELECT 1 FROM customer_onesa_identities WHERE customer_id=$1',[customer])).rowCount,1);
    assert.equal((await db.query('SELECT 1 FROM customer_account_closures WHERE customer_id=$1',[customer])).rowCount,0);
    assert.equal((await request('GET','session',undefined,customerCookie)).statusCode,200,'the account is untouched');
  });

  await t.test('a PasoFi-login customer deletes their account and login in the app', async () => {
    await rebuild();
    const closed = await request('POST','onesa/close-account',{confirm:'delete-account'},customerCookie);
    assert.equal(closed.statusCode,200,closed.body);
    assert.equal(closed.headers['cache-control'],'no-store');
    assert.equal(closed.json().closed,true);
    assert.equal(closed.json().loginRemoved,true);
    assert.equal(closed.cookies.length,0,'the ordinary sign-out clears the cookie');
    const signedOut = await request('DELETE','session',undefined,customerCookie);
    assert.ok([200,204].includes(signedOut.statusCode),signedOut.body);
    assert.ok(signedOut.cookies.some(c=>c.name.endsWith('demo_session') && !c.value));
    assert.equal(users.has(subject),false,'the provider login is deleted');
    assert.equal((await db.query('SELECT 1 FROM customer_onesa_identities WHERE customer_id=$1',[customer])).rowCount,1,
      'the sign-in mapping stays as a tombstone, so federated-account rules keep the account closed');
    const closure = (await db.query('SELECT provider_subject,provider_deleted_at FROM customer_account_closures WHERE customer_id=$1',[customer])).rows;
    assert.equal(closure.length,1);
    assert.equal(closure[0].provider_subject,null,'the provider user ID is discarded once the login is deleted');
    assert.ok(closure[0].provider_deleted_at);
    const sessions = await db.query("SELECT count(*) FILTER (WHERE revoked_at IS NULL OR access_ciphertext<>'') AS live FROM customer_onesa_sessions WHERE customer_id=$1",[customer]);
    assert.equal(Number(sessions.rows[0].live),0,'every session is revoked and its credential discarded');
    const renewals = await db.query(`SELECT count(*) FILTER (WHERE expires_at>now() OR refresh_ciphertext<>'' OR access_ciphertext<>'') AS live
      FROM onesa_session_renewals WHERE subject=$1`,[pasofiCustomerId(subject)]);
    assert.equal(Number(renewals.rows[0].live),0,'stored provider credentials are discarded');
    assert.equal((await request('GET','session',undefined,customerCookie)).statusCode,401);
    const reopened = await signIn(own(subject));
    assert.equal(reopened.statusCode,403,reopened.body);
    assert.deepEqual(reopened.json(),{error:'account_closed'});
    const guest = await newGuest();
    for (const options of [{openExisting:true},{ask:{}},{ask:{leaveGuest:false}},{ask:{leaveGuest:true}}]) {
      const withGuest = await signIn(own(subject),{guest:guest.cookie,...options});
      assert.equal(withGuest.statusCode,403,JSON.stringify(options)+' '+withGuest.body);
      assert.deepEqual(withGuest.json(),{error:'account_closed'},'opening the existing account never reopens a deleted one');
    }
    assert.deepEqual((await request('GET','session',undefined,guest.cookie)).json(),{customerId:guest.id,guest:true});
    assert.equal((await request('POST','onesa/close-account',{confirm:'delete-account'},customerCookie)).statusCode,401);
    assert.equal((await db.query('SELECT 1 FROM customers WHERE id=$1',[customer])).rowCount,1,'purchase records keep their account reference');
    assert.equal((await request('GET','session',undefined,legacyCookie)).statusCode,200,'other accounts are unaffected');
    const fresh = await signIn(own('auth0|' + randomBytes(12).toString('hex')));
    assert.equal(fresh.statusCode,200,fresh.body);
    assert.notEqual(fresh.json().customerId,customer,'signing up again starts a new account');
  });

  await t.test('an interrupted login deletion blocks the login and finishes later', async () => {
    await rebuild();
    const pending = 'auth0|' + randomBytes(12).toString('hex');
    const signedIn = await signIn(own(pending));
    const pendingCustomer = signedIn.json().customerId;
    users.set(pending,'pasofi-customers');
    deleteFails = true;
    const closed = await request('POST','onesa/close-account',{confirm:'delete-account'},cookieOf(signedIn,'demo_session'));
    assert.equal(closed.statusCode,200,closed.body);
    assert.equal(closed.json().loginRemoved,false);
    const row = (await db.query('SELECT provider_subject,attempts FROM customer_account_closures WHERE customer_id=$1',[pendingCustomer])).rows[0];
    assert.deepEqual(row,{provider_subject:pending,attempts:1});
    const reopened = await signIn(own(pending));
    assert.equal(reopened.statusCode,403,reopened.body);
    assert.deepEqual(reopened.json(),{error:'account_closed'});
    deleteFails = false;
    await configureOnesaCustomer(true,()=>true).retryClosures(db);
    assert.equal(users.has(pending),false);
    const done = (await db.query('SELECT provider_subject,provider_deleted_at FROM customer_account_closures WHERE customer_id=$1',[pendingCustomer])).rows[0];
    assert.equal(done.provider_subject,null);
    assert.ok(done.provider_deleted_at);
  });
});
