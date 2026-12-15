import {useEffect, useRef, useState} from 'react';
import {api, ApiError} from '../api';
import {type Staff, type Site, cashListUrl,finishMutation, localDate, messageFor, mutationIntent} from '../business';
import {sellingSiteId} from './selling-site';

type RefundOption = {siteId:string;siteName:string;currency:string};
type Shift = {id:string;refundOnly?:boolean;agentId:string;siteId:string;currency:string;openingMinor:string;openedAt:string;closedAt:string|null;countedMinor:string|null;expectedMinor:string;differenceMinor:string|null;closeNote:string|null;saleCount:string;salesMinor:string;commissionMinor:string;refundsMinor:string;commissionReversedMinor:string};
type Draft = {path:string;body:{siteId:string;currency:string;openingMinor:number;refundOnly?:true}|{countedMinor:number;note:string}};
function cash(value:string,currency:string) { const number=BigInt(value),absolute=number<0n?-number:number;return `${currency} ${number<0n?'-':''}${absolute/100n}.${String(absolute%100n).padStart(2,'0')}`; }
function amount(value:string) { if(!/^\d{1,11}(?:\.\d{1,2})?$/.test(value))throw Error('Enter a cash amount with no more than two decimal places.');const [whole,fraction='']=value.split('.');const result=Number(whole)*100+Number(fraction.padEnd(2,'0'));if(result>1_000_000_000_000)throw Error('The cash amount exceeds the supported limit.');return result; }
export default function CashShifts({staff,selling,users=[],title="Cash shifts",headingRef}:{staff:Staff;selling:boolean;users?:Staff[];title?:string;headingRef?:React.Ref<HTMLHeadingElement>}) {
 const [shifts,setShifts]=useState<Shift[]>([]),[sites,setSites]=useState<Site[]>([]),[currencies,setCurrencies]=useState<string[]>([]);
 const [refundOptions,setRefundOptions]=useState<RefundOption[]>([]),[refund,setRefund]=useState<RefundOption|null>(null);
 const [selectedSiteId,setSiteId]=useState(''),[currency,setCurrency]=useState(''),[opening,setOpening]=useState('0.00');
 const [closing,setClosing]=useState<Shift|null>(null),[counted,setCounted]=useState(''),[note,setNote]=useState('');
 const [draft,setDraft]=useState<Draft|null>(null),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const [showOpening,setShowOpening]=useState(false);
 const [readState,setReadState]=useState<'loading'|'ready'|'failed'>('loading');
 const readRevision=useRef(0);
 const [activeOnly,setActiveOnly]=useState(false),[nextCursor,setNextCursor]=useState<string|null>(null),[canFilter,setCanFilter]=useState(false);
 const live=useRef(false),owner=`staff:${staff.staffId}`;
 const savedHeading=useRef<HTMLHeadingElement>(null);
 const focusSavedClose=useRef(false);
 const siteId=sellingSiteId(sites,selectedSiteId);
 async function verify() { const current=await api<Staff>('/api/staff/session');if(current.staffId!==staff.staffId||current.version!==staff.version||current.role!==staff.role||current.status!=='approved')throw new ApiError(401,'staff_changed'); }
 function clearOnAccessLoss(error:unknown) {
  if(!(error instanceof ApiError) || ![401,403].includes(error.status))return;
  setReadState('failed');
  setShifts([]);setSites([]);setCurrencies([]);setRefundOptions([]);setNextCursor(null);setCanFilter(false);
  setDraft(null);setClosing(null);setRefund(null);setConfirmed(false);setCounted('');setNote('');setShowOpening(false);
  setSiteId('');setCurrency('');setOpening('0.00');
 }
 async function refresh(active=activeOnly,before:string|null=null) {
  const revision=++readRevision.current;
  setReadState('loading');
  try {
   await verify();
   const [result,locations]=await Promise.all([
    api<{shifts:Shift[];currencies:string[];refundOptions?:RefundOption[];nextCursor?:string|null}>(cashListUrl('/api/staff/cash-shifts',active,before)),
    api<{sites:Site[]}>('/api/staff/sites'),
   ]);
   if(!live.current || revision!==readRevision.current)return;
   setShifts(previous=>before?[...previous,...result.shifts]:result.shifts);
   setCanFilter(result.nextCursor!==undefined);setNextCursor(result.nextCursor??null);setActiveOnly(active);
   const options=result.refundOptions??[];
   setRefundOptions(options);setRefund(selected=>options.find(option=>option.siteId===selected?.siteId && option.currency===selected.currency)??null);
   setCurrencies(result.currencies);setSites(locations.sites);setCurrency(value=>value||result.currencies[0]||'');
   setReadState('ready');
  } catch(error) {
   if(live.current && revision===readRevision.current){
    setReadState('failed');
    clearOnAccessLoss(error);
   }
   throw error;
  }
 }
 async function showPage(active:boolean,before:string|null=null){
  const previousFilter=activeOnly;
  setActiveOnly(active);setBusy(true);
  try{await refresh(active,before);}catch(error){
   if(live.current){
    setActiveOnly(previousFilter);
    setMessage(messageFor(error));
   }
  }
  finally{if(live.current)setBusy(false);}
 }
 async function load() {
  setBusy(true);setMessage('');
  try {
   await refresh();
   const saved=sessionStorage.getItem(`pamofi.operation:${owner}:cash-shift`);
   if(live.current && saved){
    const request:Draft=JSON.parse(JSON.parse(saved).payload);
    focusSavedClose.current='countedMinor' in request.body;
    setDraft(request);
   }
  }catch(error){
   if(live.current)setMessage(messageFor(error));
  }finally{if(live.current)setBusy(false);}
 }
 useEffect(()=>{live.current=true;void load();return()=>{live.current=false;++readRevision.current;};},[staff.staffId,staff.version]);
 useEffect(()=>{
  if(draft && focusSavedClose.current){
   focusSavedClose.current=false;
   const frame=requestAnimationFrame(()=>savedHeading.current?.focus());
   return ()=>cancelAnimationFrame(frame);
  }
 },[draft]);
 useEffect(()=>{if(closing && !draft)savedHeading.current?.focus();},[closing]);
 async function submit(event:React.FormEvent) {
  event.preventDefault();if(busy||!confirmed||(!draft&&!closing&&!refund&&(!selling||!siteId||!currency)))return;
  let request:Draft;
  if(!draft && closing && note.trim().length<10){setMessage('Enter a reconciliation note of at least 10 characters.');return;}
  try{request=draft??(closing?{path:`/api/staff/cash-shifts/${closing.id}/close`,body:{countedMinor:amount(counted),note:note.trim()}}:{path:'/api/staff/cash-shifts',body:{siteId:refund?.siteId??siteId,currency:refund?.currency??currency,openingMinor:amount(opening),...(refund?{refundOnly:true as const}:{})}});}catch(error){setMessage((error as Error).message);return;}
  setBusy(true);setMessage('');
  try {
   await verify();const key=mutationIntent(owner,'cash-shift',request);setDraft(request);
   await api(request.path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(request.body)});
   finishMutation(owner,'cash-shift');if(!live.current)return;
   setShowOpening(false);setDraft(null);setClosing(null);setRefund(null);setConfirmed(false);setCounted('');setNote('');setMessage('Cash shift saved. Recorded amounts remain available for reconciliation.');
   await refresh().catch(() => { /* The shift write succeeded. Read status reports any refresh failure separately. */ });
  }catch(error){
   if(live.current)clearOnAccessLoss(error);
   if(live.current && error instanceof ApiError && error.status===428 && error.code==='staff_mfa_required')setConfirmed(false);
   const rejected=error instanceof ApiError && (
    (error.status===409 && ['shift_already_open','currency_unavailable','site_unavailable','commerce_disabled','shift_already_closed','shift_unavailable','refund_payout_pending','refund_not_approved'].includes(error.code)) ||
    (error.status===400 && ['invalid_shift','invalid_shift_close'].includes(error.code))
   );
   if(rejected){
    finishMutation(owner,'cash-shift');
    if(live.current){
     setDraft(null);setClosing(null);setRefund(null);setConfirmed(false);setCounted('');setNote('');
     await refresh().catch(() => { /* Keep the original rejection and the separate read status. */ });
    }
   }
   if(live.current)setMessage(messageFor(error,'The result is unconfirmed. Retry the saved shift request before making another adjustment.'));
  }finally{if(live.current)setBusy(false);}
 }
 const agentView=staff.role==='agent';
 const hasOpenShift=shifts.some(shift=>!shift.closedAt);
 const showForm=!!(draft || closing || refund || showOpening || !hasOpenShift || refundOptions.length);
 const savedShift=draft && 'countedMinor' in draft.body ? shifts.find(shift=>draft.path===`/api/staff/cash-shifts/${shift.id}/close`) : undefined;
 return <section className="workspace-card"><div className="workspace-section-head"><div><h3 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{title}</h3><p>Expected cash is your opening float plus cash sales, less refunds. Commission is tracked separately.</p></div><button className="secondary" disabled={busy} onClick={load}>Refresh shifts</button></div>
  {message&&<p role="status" className="feedback">{message}</p>}
  {readState==='loading' && <p role="status">{shifts.length ? 'Refreshing cash shifts…' : 'Loading cash shifts…'}</p>}
  {readState==='failed' && <p role="status">{shifts.length ? 'Cash shifts could not be refreshed. Showing the last confirmed records.' : 'Cash shifts are unavailable. Select Refresh shifts to try again.'}</p>}
  {agentView && readState==='ready' && !showForm && <button type="button" className="secondary" disabled={busy} onClick={()=>{setShowOpening(true);setConfirmed(false);}}>Open another shift</button>}
  {agentView && readState==='ready' && showForm && <form className="form-grid" onSubmit={submit}><h4 ref={savedHeading} tabIndex={-1}>{draft?'Recover saved shift request':closing?'Close cash shift':refund?'Open refund-only shift':'Open cash shift'}</h4>
   {!draft&&!closing&&!refund&&refundOptions.length>0&&<div><p>An approved refund needs a cash shift. Count the cash available for the return.</p>{refundOptions.map(option=><button type="button" className="secondary" key={option.siteId+option.currency} disabled={busy} onClick={()=>{setRefund(option);setConfirmed(false);setOpening('0.00');}}>Open refund shift for {option.siteName} · {option.currency}</button>)}</div>}
   {draft && 'countedMinor' in draft.body && savedShift && <p>Saved closing count for {sites.find(site=>site.id===savedShift.siteId)?.name ?? savedShift.siteId}: {cash(String(draft.body.countedMinor),savedShift.currency)}. {draft.body.note}</p>}
   {draft?<p className="notice">The original request is saved. Retry it without opening a second shift or changing your counted cash.</p>:<fieldset disabled={busy} onChange={()=>setConfirmed(false)}>{closing?<><p>{sites.find(site=>site.id===closing.siteId)?.name??closing.siteId} · {closing.currency}</p><label>Counted cash<input required inputMode="decimal" value={counted} onChange={event=>setCounted(event.target.value)}/></label><label>Reconciliation note<textarea required minLength={10} maxLength={500} value={note} onChange={event=>setNote(event.target.value)}/></label></>:<>{refund?<p>{refund.siteName} · {refund.currency} · Refunds only</p>:<><label>Shift site<select required value={siteId} onChange={event=>setSiteId(event.target.value)}><option value="">Choose a site</option>{sites.map(site=><option key={site.id} value={site.id} disabled={site.enabled===false}>{site.name}</option>)}</select></label><label>Shift currency<select required value={currency} onChange={event=>setCurrency(event.target.value)}>{currencies.map(value=><option key={value}>{value}</option>)}</select></label></>}<label>Opening cash float<input required inputMode="decimal" value={opening} onChange={event=>setOpening(event.target.value)}/></label></>}</fieldset>}
   <label className="check-label"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event=>setConfirmed(event.target.checked)}/>{draft?'I am retrying the saved request without changing the cash count.':'I have counted the cash and confirm this amount.'}</label>
   <button className="primary" disabled={busy||!confirmed||(!draft&&!closing&&!refund&&(!selling||!siteId||!currency))}>{draft?'Retry saved shift request':closing?'Confirm counted cash and close':refund?'Confirm refund-only shift':'Open shift'}</button>{refund&&!draft&&!closing&&<button type="button" className="secondary" disabled={busy} onClick={()=>{setRefund(null);setConfirmed(false);}}>Cancel refund shift</button>}{closing&&!draft&&<button type="button" className="secondary" disabled={busy} onClick={()=>{setClosing(null);setConfirmed(false);}}>Keep shift open</button>}
   {showOpening && hasOpenShift && !closing && !refund && !draft && <button type="button" className="secondary" disabled={busy} onClick={()=>{setShowOpening(false);setConfirmed(false);}}>Cancel opening</button>}
  </form>}
  {canFilter&&<label className="check-label"><input type="checkbox" checked={activeOnly} disabled={busy} onChange={event=>void showPage(event.target.checked)}/>Open shifts only</label>}
  {shifts.length===0 ? readState==='ready' && <p>{activeOnly?'No open cash shifts.':'No cash shifts recorded. An agent needs an open shift for the sale location and currency.'}</p>:<div className="table-scroll cashier-records"><table><thead><tr><th>Shift</th>{!agentView && <><th>Cash sales</th><th>Refunds</th><th>Commission</th></>}<th>Expected cash</th><th>Count and difference</th>{agentView && <th>Action</th>}</tr></thead><tbody>{shifts.map(shift=><tr key={shift.id}>
    <td data-label="Shift"><strong>{sites.find(site=>site.id===shift.siteId)?.name??shift.siteId}</strong>
      <small>{shift.closedAt?'Closed':'Open'} · {localDate(shift.openedAt)}{shift.refundOnly?' · Refunds only':''}</small>
      <details className={agentView ? "cashier-shift-details" : "cashier-shift-details drawer-mobile-details"}><summary>Shift details</summary>
        <small>Sales: {cash(shift.salesMinor,shift.currency)} · {shift.saleCount} sales</small>
        <small>Refunds: {cash(shift.refundsMinor,shift.currency)}</small>
        <small>Commission: {cash(shift.commissionMinor,shift.currency)} · Reversed: {cash(shift.commissionReversedMinor,shift.currency)}</small>
        <small>Agent: {shift.agentId===staff.staffId?staff.displayName:users.find(user=>user.staffId===shift.agentId)?.displayName??shift.agentId}</small><small>Reference: {shift.id}</small>
      </details>
      {!agentView && <span className="drawer-wide-detail"><small>Agent: {users.find(user=>user.staffId===shift.agentId)?.displayName??shift.agentId}</small><small>Reference: {shift.id}</small></span>}
    </td>
    {!agentView && <><td className="drawer-wide-detail">{cash(shift.salesMinor,shift.currency)}<small>{shift.saleCount} sales</small></td><td className="drawer-wide-detail">{cash(shift.refundsMinor,shift.currency)}</td><td className="drawer-wide-detail">{cash(shift.commissionMinor,shift.currency)}<small>Reversed: {cash(shift.commissionReversedMinor,shift.currency)}</small></td></>}
    <td data-label="Expected cash">{cash(shift.expectedMinor,shift.currency)}</td>
    <td data-label="Counted cash">{shift.countedMinor===null?'Awaiting count':<>{cash(shift.countedMinor,shift.currency)}<small>Difference: {cash(shift.differenceMinor!,shift.currency)}</small><small>{shift.closeNote}</small></>}</td>
    {agentView && <td data-label="Action">{!shift.closedAt && <button className="secondary" disabled={busy||readState!=='ready'||!!draft} onClick={()=>{setClosing(shift);setRefund(null);setCounted('');setNote('');setConfirmed(false);}}>Count and close</button>}</td>}
  </tr>)}</tbody></table></div>}
  {nextCursor&&<button type="button" className="secondary" disabled={busy} onClick={()=>void showPage(activeOnly,nextCursor)}>Load more shifts</button>}
 </section>;
}
