// Countdown for status.html, served unchanged from the router's portal folder.
// RouterOS writes the remaining seconds into the expiry dialog's data-left.
(function(){
const g=id=>document.getElementById(id),dialog=g('expiry'),duration=dialog&&dialog.dataset?dialog.dataset.left:'',seconds=Number(duration),remaining=g('remaining'),message=g('connection-message');
// The end of a bundle is known to PasoFi, not to this router. So a paid connection leaves
// a note for login.html: without a connection, the next visit leads once to PasoFi's own
// page, which names the reason or connects again. Free time takes the note away.
const paid=!!dialog&&!remaining;
try{if(paid)localStorage.setItem('paid','1');else localStorage.removeItem('paid');}catch(e){}
// PasoFi's website sends a phone here to learn which hotspot it is, and marks the address.
// The link "I already have a bundle" names it. With a bundle online there is no such link.
const own=g('bundle');
if(own&&location.hash==='#connect'){g('connection-title').textContent='Connecting your bundle.';message.textContent='This takes a moment.';location.replace(own.href);}
// Data left in the same units as PasoFi's own pages. PasoFi's answer to the sign-in names the bundle's end.
const data=g('data'),ends=g('ends'),until=ends&&/^PF:ends=(.+)/.exec(ends.dataset.text),date=until&&new Date(until[1]);
if(data&&data.dataset.bytes>0)data.textContent=(Math.floor(data.dataset.bytes/1e6)/1e3).toFixed(3)+' GB';
if(date&&date>0){ends.lastElementChild.textContent=date.toLocaleString('en-GB',{weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});ends.hidden=false;}
// Data runs out without a countdown: ask the router once when the customer comes back here.
if(paid)document.addEventListener('visibilitychange',()=>{if(!document.hidden)fetch('/api',{cache:'no-store'}).then(r=>r.json()).then(s=>{if(s.captive===true)location.replace('/login');}).catch(()=>{});});
if(!duration||!Number.isSafeInteger(seconds)||seconds<0||(!seconds&&!remaining))return;
const deadline=Date.now()+seconds*1000;let timer,warned=false,expired=false;
function update(){
if(expired||document.hidden)return;
const left=Math.max(0,Math.ceil((deadline-Date.now())/1000));
if(remaining)remaining.textContent=Math.floor(left/60)+':'+String(left%60).padStart(2,'0');
// One plain warning on free time while there is still time to act.
if(remaining&&left>0&&left<=60&&!warned){warned=true;message.textContent='Less than a minute left. Buy, redeem or reconnect now to stay online.';}
if(left===0){
expired=true;clearInterval(timer);
if(remaining)g('trial-clock').hidden=true;
// The dialog holds the matching ended-session wording for this login type.
g('connection-title').textContent=g('expiry-title').textContent;
message.textContent=g('expiry-text').textContent;
if(typeof dialog.showModal==='function')dialog.showModal();
// The router stops half a minute early; after that PasoFi knows whether the bundle is used up.
if(paid)setTimeout(()=>{if(dialog.open)location.replace('/login');},35000);
}}
if(seconds>0)timer=setInterval(update,1000);
document.addEventListener('visibilitychange',update);
window.addEventListener('pageshow',update);
update();
})();
