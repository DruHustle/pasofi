// Countdown for status.html, served unchanged from the router's portal folder.
// RouterOS writes the remaining seconds into the expiry dialog's data-left.
(function(){
const g=id=>document.getElementById(id),dialog=g('expiry'),duration=dialog&&dialog.dataset?dialog.dataset.left:'',seconds=Number(duration),remaining=g('remaining'),message=g('connection-message');
if(!duration||!Number.isSafeInteger(seconds)||seconds<0||(!seconds&&!remaining))return;
const deadline=Date.now()+seconds*1000;let timer,warned=false,expired=false;
function update(){
if(expired||document.hidden)return;
const left=Math.max(0,Math.ceil((deadline-Date.now())/1000));
if(remaining)remaining.textContent=Math.floor(left/60)+':'+String(left%60).padStart(2,'0');
// One plain warning on welcome time while there is still time to act.
if(remaining&&left>0&&left<=60&&!warned){warned=true;message.textContent='Less than a minute left. Buy, redeem or reconnect now to stay online.';}
if(left===0){
expired=true;clearInterval(timer);
if(remaining)g('trial-clock').hidden=true;
// The dialog holds the matching ended-session wording for this login type.
g('connection-title').textContent=g('expiry-title').textContent;
message.textContent=g('expiry-text').textContent;
if(typeof dialog.showModal==='function')dialog.showModal();
}}
if(seconds>0)timer=setInterval(update,1000);
document.addEventListener('visibilitychange',update);
window.addEventListener('pageshow',update);
update();
})();
