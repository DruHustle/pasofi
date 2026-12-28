import {useEffect,useRef,useState} from 'react';
import {api,ApiError} from '../api';
import {type Capabilities,type Site,type Staff,finishMutation,messageFor,mutationIntent} from '../business';
import ActionResult from './ActionResult';
import {siteStatus} from './labels';
import {isFirstTry,signInCheckMessage,stoppedBySignInCheck,useReturnedForm} from './staff-session';

type Draft={siteId:string;body:{enabled:boolean;expectedVersion:string;reason:string}};
type Form={siteId:string;version:string;reason:string};
const versionPattern=/^[1-9][0-9]{0,18}$/;
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function validVersion(value:unknown):value is string{return typeof value==='string'&&versionPattern.test(value)&&BigInt(value)<=9223372036854775807n;}
function object(value:unknown):value is Record<string,unknown>{return !!value&&typeof value==='object'&&!Array.isArray(value);}
function restoredDraft(raw:string):Draft{
 if(raw.length>5000)throw Error('invalid_saved_decision');
 const saved:unknown=JSON.parse(raw);
 if(!object(saved)||Object.keys(saved).some(key=>!['key','payload'].includes(key))||typeof saved.key!=='string'||!uuidPattern.test(saved.key)||typeof saved.payload!=='string'||saved.payload.length>3000)throw Error('invalid_saved_decision');
 const value:unknown=JSON.parse(saved.payload);
 if(!object(value)||Object.keys(value).some(key=>!['siteId','body'].includes(key))||typeof value.siteId!=='string'||!uuidPattern.test(value.siteId)||!object(value.body))throw Error('invalid_saved_decision');
 const body=value.body;
 if(Object.keys(body).some(key=>!['enabled','expectedVersion','reason'].includes(key))||typeof body.enabled!=='boolean'||!validVersion(body.expectedVersion)||typeof body.reason!=='string'||body.reason.length<10||body.reason.length>500||body.reason.trim()!==body.reason)throw Error('invalid_saved_decision');
 return value as Draft;
}
function reviewable(site:Site):site is Site&{enabled:boolean;version:string}{return typeof site.enabled==='boolean'&&validVersion(site.version);}

function Status({site,demo}:{site:Site;demo:boolean}){
 const status=siteStatus(site,demo);
 return <><span className={`status-pill ${status.tone}`}>{status.text}</span>{demo&&<span>Demo site (no real payment)</span>}
  {site.enabled&&!demo&&site.kind!=='online'&&site.cashSalesApproved!==true&&<small>Cash sales start after the network check. PasoFi’s technical team switches this on.</small>}</>;
}

export default function SalesLocationStatus({staff,sites,capabilities,onSites}:{staff:Staff;sites:Site[];capabilities:Capabilities|null;onSites:(sites:Site[])=>void}) {
 // Verifying the sign-in leaves this page; the same review comes back while the site is unchanged.
 const returned:Partial<Form>|null=useReturnedForm(staff.staffId,():Form=>({siteId:selected?.id??'',version:selected?.version??'',reason}),'site-sales');
 const [selected,setSelected]=useState<(Site&{enabled:boolean;version:string})|null>(()=>{const site=sites.find(item=>item.id===returned?.siteId);return site&&reviewable(site)&&site.version===returned?.version?site:null;}),[reason,setReason]=useState(returned?.reason??'');
 const [draft,setDraft]=useState<Draft|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const [storageReady,setStorageReady]=useState(false),[storageProblem,setStorageProblem]=useState<'unreadable'|'unavailable'|null>(null),[reviewedRecovery,setReviewedRecovery]=useState(false);
 const live=useRef(false),owner=`staff:${staff.staffId}`;
 const canChange=capabilities?.salesLocationStatus===true&&staff.status==='approved'&&staff.role==='admin';
 useEffect(()=>{
  live.current=true;
  try{const saved=sessionStorage.getItem(`pamofi.operation:${owner}:sales-location-status`);if(saved){try{setDraft(restoredDraft(saved));}catch{setStorageProblem('unreadable');}}}
  catch{setStorageProblem('unavailable');}
  finally{setStorageReady(true);}
  return()=>{live.current=false;};
 },[owner]);
 async function verify(){const current=await api<Staff>('/api/staff/session');if(current.staffId!==staff.staffId||current.version!==staff.version||current.status!=='approved'||current.role!=='admin'||current.mfaVerified!==true)throw new ApiError(401,'staff_changed');}
 async function refresh(){await verify();const result=await api<{sites:Site[]}>('/api/staff/sites');if(live.current)onSites(result.sites);}
 async function reload(){if(busy)return;setBusy(true);try{await refresh();if(live.current){setReviewedRecovery(true);setMessage('Sites refreshed.');}}catch(error){if(live.current)setMessage(messageFor(error));}finally{if(live.current)setBusy(false);}}
 async function discardUnreadable(){if(busy||storageProblem!=='unreadable'||!reviewedRecovery)return;setBusy(true);try{await refresh();if(!live.current)return;finishMutation(owner,'sales-location-status');setStorageProblem(null);setReviewedRecovery(false);setMessage('Unreadable decision discarded. An earlier change may still have been saved. Check the list before making another decision.');}catch(error){if(live.current)setMessage(messageFor(error,'The saved record could not be cleared. No change was sent to the server.'));}finally{if(live.current)setBusy(false);}}
 function choose(site:Site){if(!canChange||!storageReady||storageProblem||busy||draft||!reviewable(site))return;setSelected(site);setReason('');setMessage('');}
 async function submit(event:React.FormEvent){
  event.preventDefault();if(busy||!canChange||!storageReady||storageProblem||(!draft&&(!selected||reason.trim().length<10)))return;
  const request:Draft=draft??{siteId:selected!.id,body:{enabled:!selected!.enabled,expectedVersion:selected!.version,reason:reason.trim()}};
  setBusy(true);setMessage('');let attempted=false,firstTry=false;
  try{
   await verify();if(!live.current)return;
   firstTry=isFirstTry(owner,'sales-location-status');const key=mutationIntent(owner,'sales-location-status',request);
   attempted=true;
   const result=await api<{site:Site;changed:boolean;replayed:boolean}>(`/api/admin/sites/${request.siteId}`,{method:'PATCH',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(request.body)});
   finishMutation(owner,'sales-location-status');if(!live.current)return;
   setDraft(null);setSelected(null);setReason('');
   const confirmation=result.replayed?'Your earlier decision was saved.':`Saved: new sales ${request.body.enabled?'are open':'are paused'} at ${sites.find(site=>site.id===request.siteId)?.name??'this site'}.`;
   // A replay returns the original decision; another administrator may have
   // changed the site since. Display a fresh read, not the replayed status.
   try{await refresh();if(live.current)setMessage(`${confirmation} The list shows the latest status.`);}
   catch{if(live.current)setMessage(`${confirmation} Refresh sites to check the latest status.`);}
  }catch(error){
   const rejected=error instanceof ApiError&&((error.status===409&&error.code==='version_conflict')||(error.status===400&&error.code==='invalid_site_status')||(error.status===404&&error.code==='not_found'));
   if(rejected){finishMutation(owner,'sales-location-status');if(live.current){setDraft(null);setSelected(null);setReason('');}try{await refresh();}catch{/* Keep the authoritative rejection; refresh remains available. */}}
   const stopped=stoppedBySignInCheck(error,firstTry);
   if(stopped)finishMutation(owner,'sales-location-status');
   // From here on only the same decision may be sent again.
   else if(attempted&&!rejected&&live.current)setDraft(request);
   if(live.current)setMessage(stopped?signInCheckMessage:rejected?messageFor(error,'This change was refused. Refresh and check the site.'):attempted?`${messageFor(error)} Send the same decision again before making another change.`:error instanceof ApiError?`${messageFor(error)} No change was sent by this attempt.`:draft?'The saved decision could not be read in this browser. No change was sent by this attempt; the earlier decision may still have completed. Enable browser storage and reload.':'The decision could not be saved in this browser, so no change was sent. Enable browser storage before trying again.');
  }finally{if(live.current)setBusy(false);}
 }
 const pendingName=draft?(sites.find(site=>site.id===draft.siteId)?.name??draft.siteId):'';
 return <section className="workspace-card" aria-labelledby="sales-locations-heading">
  <div className="workspace-section-head"><h3 id="sales-locations-heading">Sales at each site</h3><button className="secondary" disabled={busy} onClick={reload}>Refresh sites</button></div>
  <p>Open or pause new sales at a site. Receipts, stock and history stay, and customers keep their Wi-Fi.</p>
  {!canChange&&<p className="notice">Sales can’t be opened or paused here until the service is updated.</p>}
  {storageProblem==='unreadable'&&<div className="notice" role="alert"><p>A saved decision can’t be read. It may already have been saved. Refresh sites and check the list before you discard it. Discarding does not undo a saved change.</p><button className="secondary" disabled={busy||!reviewedRecovery} onClick={discardUnreadable}>Discard unreadable local decision after review</button></div>}
  {storageProblem==='unavailable'&&<p className="notice" role="alert">Saved decisions cannot be checked because browser storage is unavailable. No change has been sent from this page. Enable browser storage and reload before making a decision; an earlier request may have completed.</p>}
  {sites.length===0?<p>No sites yet.</p>:<ul className="inventory-list">{sites.map(site=><li key={site.id}><div><strong>{site.name}</strong><Status site={site} demo={capabilities?.demo===true}/></div>{canChange&&reviewable(site)&&<button className="secondary" disabled={busy||!!draft||!storageReady||!!storageProblem} onClick={()=>choose(site)} aria-label={`Review sales status for ${site.name}`}>Review</button>}</li>)}</ul>}
  {(selected||draft)&&<form className="form-grid" onSubmit={submit}>
   <h4>{draft?`No answer yet for ${pendingName}`:`${selected!.enabled?'Pause':'Open'} new sales at ${selected!.name}`}</h4>
   {draft?<div className="notice"><p><strong>{draft.body.enabled?'Open':'Pause'} new sales at {pendingName}</strong><br/>Reason: {draft.body.reason}</p><p>Send it again to see the result. It cannot overwrite a later change.</p></div>:<fieldset disabled={busy||!canChange}><label>Reason<textarea required minLength={10} maxLength={500} rows={3} value={reason} onChange={event=>setReason(event.target.value)} aria-describedby="sales-location-reason-hint"/></label><p id="sales-location-reason-hint">At least 10 characters.</p></fieldset>}
   <button className="primary" disabled={busy||!canChange||!storageReady||!!storageProblem||(!draft&&reason.trim().length<10)}>{draft?'Send it again':selected!.enabled?'Pause new sales':'Open new sales'}</button>
   {!draft&&<button type="button" className="secondary" disabled={busy} onClick={()=>{setSelected(null);setReason('');}}>Cancel</button>}
  </form>}
  <ActionResult text={message}/>
 </section>;
}
