import {createHmac,hkdfSync,randomBytes,randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import type {AccessContractVersion} from './credentials.js';

// A phone that signed in with a bundle is recognised by its Wi-Fi address and can
// come back online without a page. The address is never stored and never logged,
// only a hash of it that is different at every site.

/** `learn` remembers phones after ordinary sign-ins, `on` also lets them back in. */
export type KnownPhonesMode='off'|'learn'|'on';
export function knownPhonesMode(value=process.env.PASOFI_KNOWN_PHONES):KnownPhonesMode {
 if(value===undefined||value==='')return 'off';
 if(value==='off'||value==='learn'||value==='on')return value;
 throw new Error('invalid_known_phones_setting');
}

const address=/^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
export function wifiAddress(raw:unknown):string|null {
 const text=typeof raw==='string'?raw.toUpperCase().replaceAll('-',':'):'';
 return address.test(text)?text:null;
}
export type AddressQuestion={address:string;tap:boolean;take?:true};
/**
 * The user names that carry an address: the address itself and `again-<address>`
 * when the phone or the page asks by itself, `start-<address>` when a person
 * pressed a button, `take-<address>` when that person wants the place of another
 * phone. Null for every other name.
 */
export function addressQuestion(name:string):AddressQuestion|null {
 const [,word,rest]=/^(again-|start-|take-)?(.*)$/.exec(name)??[];
 const found=wifiAddress(rest);
 return found?{address:found,tap:word==='start-'||word==='take-',...(word==='take-'?{take:true as const}:{})}:null;
}

export type PhoneHash=(siteId:string,address:string)=>Buffer;
// Derived from a secret that both containers have. Changing it forgets all phones.
const hasher=(secret:string,label:string)=>{
 const key=Buffer.from(hkdfSync('sha256',secret,'',label,32));
 return (owner:string,found:string)=>createHmac('sha256',key).update(`${owner.toLowerCase()}|${found}`).digest();
};
export const phoneHasher=(secret:string):PhoneHash=>hasher(secret,'pasofi-known-phones');
/** How the ledger tells a customer's phones apart: the same at every site, and different for another customer. */
export function phoneKeyMaker(secret:string):(customerId:string,address:string)=>string {
 const hash=hasher(secret,'pasofi-ledger-phones');
 return (customerId,found)=>hash(customerId,found).toString('hex');
}

const keepFor="interval '30 days'";
// A phone may change its address, so this is more than any bundle allows at once.
const phonesPerSite=10;
type SignedIn={customerId:string;siteId:string;version:AccessContractVersion;windowKey:Buffer|null};
async function changePhones(pool:Pool,work:(client:Pick<Pool,'query'>)=>Promise<void>) {
 const client=await pool.connect();
 try {
  await client.query('BEGIN');
  // Two phones and two customers can change places at the same moment.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('known-phones',0))");
  await work(client);
  await client.query('COMMIT');
 } catch(error) { await client.query('ROLLBACK').catch(()=>{});throw error; }
 finally { client.release(); }
}
async function knowPhone(client:Pick<Pool,'query'>,phone:Buffer,by:SignedIn) {
 await client.query(`INSERT INTO known_phones(phone_hash,customer_id,site_id,access_contract_version,window_key) VALUES($1,$2,$3,$4,$5)
  ON CONFLICT(phone_hash) DO UPDATE SET customer_id=EXCLUDED.customer_id,site_id=EXCLUDED.site_id,access_contract_version=EXCLUDED.access_contract_version,window_key=EXCLUDED.window_key,connected_at=now()`,
  [phone,by.customerId,by.siteId,by.version,by.windowKey]);
}
/**
 * After an ordinary sign-in was accepted: the phone's latest customer, and the
 * customer's latest phone, or the latest ten of this site for a bundle that
 * several phones may use at once.
 */
export async function rememberPhone(pool:Pool,phone:Buffer,credential:SignedIn&{id:string},bundle:BundlePhones=oneOrUnknown) {
 await changePhones(pool,async client=>{
  await client.query('UPDATE radius_credentials SET phone_hash=$2 WHERE id=$1',[credential.id,phone]);
  await forgetPhones(client,phone,credential.customerId,bundle);
  await knowPhone(client,phone,credential);
  if(bundle.several)await client.query(`DELETE FROM known_phones WHERE customer_id=$1 AND site_id=$2 AND phone_hash NOT IN
   (SELECT phone_hash FROM known_phones WHERE customer_id=$1 AND site_id=$2 ORDER BY phone_hash=$3 DESC,connected_at DESC LIMIT ${phonesPerSite})`,[credential.customerId,credential.siteId,phone]);
 });
}
/**
 * After an ordinary sign-in was refused because the bundle is in use. The phone
 * showed valid details, and only when it is known can the router's page go on
 * with its address. Nothing is forgotten: nobody has come online.
 */
export async function rememberRefusedPhone(pool:Pool,phone:Buffer,by:SignedIn) {
 await changePhones(pool,client=>knowPhone(client,phone,by));
}
/**
 * What the ledger's answer says about the bundle. `several`: more than one phone
 * may use it at once. `everywhere`: this phone's hash at every site, when the
 * ledger names a number at all.
 */
export type BundlePhones={several:boolean;everywhere:Buffer[]};
const oneOrUnknown:BundlePhones={several:false,everywhere:[]};
export async function bundlePhones(pool:Pick<Pool,'query'>,phones:number|null,hashAt:(siteId:string)=>Buffer):Promise<BundlePhones> {
 if(phones===null)return oneOrUnknown;
 return {several:phones>1,everywhere:(await pool.query('SELECT DISTINCT site_id FROM radius_nas')).rows.map(row=>hashAt(row.site_id))};
}
/**
 * A sign-in ends this for the customer's other phones at every site, unless the
 * bundle is for several. And a phone that was sold or lent no longer comes back
 * with its former owner's bundle, at the other site either. Also done where
 * phones are not remembered.
 */
export async function forgetPhones(pool:Pick<Pool,'query'>,phone:Buffer,customerId:string,bundle:BundlePhones=oneOrUnknown) {
 if(!bundle.several)await pool.query('DELETE FROM known_phones WHERE customer_id=$1 AND phone_hash<>$2',[customerId,phone]);
 if(bundle.everywhere.length)await pool.query('DELETE FROM known_phones WHERE customer_id<>$1 AND phone_hash=ANY($2::bytea[])',[customerId,bundle.everywhere]);
}
export async function findPhone(pool:Pool,phone:Buffer):Promise<{customerId:string;version:AccessContractVersion;windowKey:string|null}|null> {
 const row=(await pool.query(`SELECT customer_id,access_contract_version,encode(window_key,'hex') AS window_key FROM known_phones WHERE phone_hash=$1 AND connected_at>now()-${keepFor}`,[phone])).rows[0];
 return row?{customerId:row.customer_id,version:row.access_contract_version,windowKey:row.window_key}:null;
}
export async function forgetOldPhones(pool:Pick<Pool,'query'>) {
 await pool.query(`DELETE FROM known_phones WHERE connected_at<now()-${keepFor}`);
 await pool.query(`UPDATE radius_credentials SET phone_hash=NULL,window_key=NULL WHERE (phone_hash IS NOT NULL OR window_key IS NOT NULL) AND created_at<now()-${keepFor}`);
}

export type AddressSignIn={id:string;repeated:boolean;priorKeys:string[]};
/**
 * The record behind one question, in place of the sign-in details a browser would
 * have fetched. It exists before the ledger is asked, so a connection that the
 * ledger opens can always be fenced. The user name and the password are random:
 * nobody can sign in with them. Call it for one question of a phone at a time.
 */
export async function openAddressSignIn(pool:Pool,ask:{phone:Buffer;nasId:string;sessionId:string;customerId:string;version:AccessContractVersion}):Promise<AddressSignIn> {
 // The router repeats a question after three seconds if it did not get the answer.
 const same=await pool.query(`SELECT id FROM radius_credentials WHERE nas_id=$1 AND phone_hash=$2 AND by_address AND radius_session_id=$3 AND customer_id=$4 AND access_contract_version=$5
   AND revoked_at IS NULL AND expires_at>now() AND created_at>now()-interval '1 minute' ORDER BY created_at DESC LIMIT 1`,[ask.nasId,ask.phone,ask.sessionId,ask.customerId,ask.version]);
 const id:string=same.rows[0]?.id??randomUUID();
 if(!same.rowCount)await pool.query(`INSERT INTO radius_credentials(id,username,secret_hash,customer_id,nas_id,expires_at,access_contract_version,phone_hash,by_address,radius_session_id)
   VALUES($1,$2,$3,$4,$5,now()+interval '2 minutes',$6,$7,true,$8)`,[id,randomBytes(24).toString('base64url'),randomBytes(32),ask.customerId,ask.nasId,ask.version,ask.phone,ask.sessionId]);
 return {id,repeated:same.rowCount!==0,priorKeys:(await earlierSignIns(pool,ask)).filter(key=>key!==id)};
}
/** The request keys of this phone's sign-ins at this router, the latest first. */
export async function earlierSignIns(pool:Pool,ask:{phone:Buffer;nasId:string;customerId:string}):Promise<string[]> {
 return (await pool.query('SELECT id FROM radius_credentials WHERE nas_id=$1 AND phone_hash=$2 AND customer_id=$3 ORDER BY created_at DESC LIMIT 50',[ask.nasId,ask.phone,ask.customerId])).rows.map(row=>row.id);
}
/** The ledger opened nothing for it, so it is no earlier sign-in of this phone either. */
export async function dropAddressSignIn(pool:Pool,id:string) {
 await pool.query('UPDATE radius_credentials SET revoked_at=now(),phone_hash=NULL WHERE id=$1',[id]);
}
/**
 * The last step before the router hears of it; clean-up in reconciler.ts relies on
 * that. False when the sign-in or the router's registration ended in the meantime.
 * Only now do the phone's earlier sign-ins end. A refused question must not end
 * them: the phone may still be online, and clean-up would count its quiet time
 * from the question and settle the connection before its Stop has arrived.
 */
export async function acceptAddressSignIn(pool:Pool,id:string,nas:{id:string;site_id:string;client_name:string},phone:Buffer):Promise<boolean> {
 const live=await pool.query(`SELECT 1 FROM radius_credentials c JOIN radius_nas n ON n.id=c.nas_id
   WHERE c.id=$1 AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp() AND n.id=$2 AND n.enabled=true AND n.site_id=$3 AND n.client_name=$4`,[id,nas.id,nas.site_id,nas.client_name]);
 if(!live.rowCount)return false;
 await pool.query(`UPDATE radius_credentials SET revoked_at=COALESCE(revoked_at,now()),superseded_at=CASE WHEN by_address THEN COALESCE(superseded_at,now()) END
   WHERE nas_id=$1 AND phone_hash=$2 AND id<>$3 AND (revoked_at IS NULL OR by_address AND superseded_at IS NULL)`,[nas.id,phone,id]);
 await pool.query('UPDATE known_phones SET connected_at=now() WHERE phone_hash=$1',[phone]);
 return true;
}

function recently(windowMs:number) {
 const seen=new Map<string,number[]>();
 const count=(key:string)=>{
  const kept=(seen.get(key)??[]).filter(at=>at>Date.now()-windowMs);
  if(kept.length)seen.set(key,kept);else seen.delete(key);
  return kept.length;
 };
 return {count,add:(key:string)=>{seen.set(key,[...(seen.get(key)??[]),Date.now()]);}};
}
/** Each router has its own process, so these numbers are kept in memory. */
export function addressLimits() {
 const questions=recently(60_000),accepted=recently(600_000);
 return {
  /**
   * 1,500 questions a minute per router get a full answer. After a power cut every
   * waiting phone asks about eight times a minute, so this is room for 180 of them.
   */
  question(nasId:string){const free=questions.count(nasId)<1500;if(free)questions.add(nasId);return free;},
  /** A phone is let in at most ten times in ten minutes. */
  mayAccept:(phone:string)=>accepted.count(phone)<10,
  accepted:accepted.add,
 };
}
/**
 * One piece of work per phone at a time. An advisory lock in the database would
 * hold one of the three connections while the ledger answers, and a few questions
 * of one phone would then keep everybody else from signing in.
 */
export function oneAtATime() {
 const last=new Map<string,Promise<unknown>>();
 return async function run<T>(key:string,work:()=>Promise<T>):Promise<T> {
  const mine=(last.get(key)??Promise.resolve()).catch(()=>{}).then(work);
  last.set(key,mine);
  try { return await mine; } finally { if(last.get(key)===mine)last.delete(key); }
 };
}
/** One line a minute per router with what happened, and nothing about who it was. */
export function addressTally(report:(message:string)=>void=message=>console.log(message)) {
 let routers=new Map<string,Map<string,number>>(),timer:NodeJS.Timeout|undefined;
 function flush() {
  clearTimeout(timer);timer=undefined;
  for(const [nasId,outcomes] of routers)report(`network-radius: sign-ins by Wi-Fi address in the last minute, router ${nasId}: ${[...outcomes].map(([outcome,times])=>`${outcome} ${times}`).join(', ')}`);
  routers=new Map();
 }
 return {flush,add(nasId:string,outcome:string) {
  const outcomes=routers.get(nasId)??new Map<string,number>();routers.set(nasId,outcomes);
  outcomes.set(outcome,(outcomes.get(outcome)??0)+1);
  if(!timer){timer=setTimeout(flush,60_000);timer.unref();}
 }};
}
