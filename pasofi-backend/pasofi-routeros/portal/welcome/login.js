// Before free time starts, login.html asks PasoFi whether this phone has a bundle, and says
// why if it cannot go online. The question is an ordinary sign-in in the background; its
// answer is the router's next page. build-install.mjs leaves out the lines with a comment.
(function(){
var d=document,root=d.documentElement,tries=0,known;
// "already authorizing, retry later": another window of this phone is asking just now.
// "configuration error (… does not have to log in)": a connection ended a second ago.
// These are no answers, so they are never a reason to start free time or to give up.
var routerBusy=/^(already|config)/;
function q(s){return d.querySelector(s)}
root.className='js';
d.addEventListener('DOMContentLoaded',function(){
root.className='';
var main=q('main'),title=q('h1'),text=q('.hero p'),free=q('#welcome'),was=[title.innerHTML,text.innerHTML],link=q('#bundle').href,nas=/nas=[\w-]+/.exec(link);
function app(page){return link.split('#')[0]+'#'+page+(nas?'?'+nas[0]:'')}
function say(a,b,look){title.textContent=a;text.textContent=b;main.className=look}
function check(){say('Checking for your bundle…','This takes a moment.','busy')}
function plain(){title.innerHTML=was[0];text.innerHTML=was[1];main.className=''}
function begin(){plain();text.textContent='We’re getting you online. No password to enter.';free.submit()}
function add(to,id,html){var box=q('#'+id)||to.appendChild(d.createElement('div'));box.id=id;box.innerHTML=html;return box}
// One answer with one button. The rest of the page is one tap away.
function offer(a,b,label,go){
var box=add(q('.card'),'one','<a class="button" href="'+q('footer a').href+'">'+label+'</a><a class="button secondary" href="#">Other ways to connect</a>');
if(go)box.firstChild.onclick=function(){go();return false};
box.lastChild.onclick=function(){plain();return false};
say(a,b,'one')}
function usedUp(){
plain();
var pop=add(d.body,'pop','<div role="dialog" aria-modal="true" aria-labelledby="up"><h2 id="up" tabindex="-1">Your bundle is used up</h2><p>Buy another bundle or redeem a voucher to get back online.</p><a class="button" href="'+app('bundles')+'">Buy another bundle</a><a class="button secondary" href="'+app('voucher')+'">Redeem voucher</a>'+(free?'<button class="secondary">Start my free time</button>':'')+'<button>Close</button></div>'),b=pop.querySelectorAll('button');
q('#up').focus();
b[b.length-1].onclick=function(){pop.remove()};
if(free)b[0].onclick=function(){pop.remove();begin()}}
function answer(word,said){
// "invalid username or password" is a refusal without a reason, for example from an older server.
// Everything else that is not PasoFi's own word comes from the router alone, such as "RADIUS
// server is not responding": PasoFi cannot be reached, so nobody knows whether there is a bundle.
var busy=routerBusy.test(said),told=/^(PF:|invalid)/.test(said);
if(/^PF:(wait|ph)/.test(said))known=1;
// After "wait" PasoFi knows this phone. Then a silent moment or a refusal without PasoFi's
// own words does not mean that there is no bundle.
var hold=busy||said==='PF:wait'||known&&said.indexOf('PF:');
if(hold&&tries++<8){if(known)say('Reconnecting your bundle.','This can take a minute.','busy');setTimeout(ask,busy?2000:6e3+3e3*Math.random(),word==='take'&&!busy?'start':word);return}
tries=0;
var start=function(){ask('start')},paid;
try{paid=told&&localStorage.paid;if(told)delete localStorage.paid}catch(e){}
if(said==='PF:used-up')usedUp();
else if(said==='PF:next')offer('Your next bundle is ready.','Start it when you want to go online.','Start my next bundle',start);
else if(said==='PF:paused')offer('Your bundle is waiting.','Tap Connect to go online.','Connect',start);
else if(said==='PF:review')offer('Please call PasoFi.','We will look at your bundle with you.','Call PasoFi');
else if(window.place&&place(said,offer,ask,link));
else if(hold||word!=='again'||!told&&!free)offer('Not connected yet.','Try again or ask a PasoFi agent for help.','Try again',function(){ask(word)});
// No bundle known here. status.js leaves a note on a phone with a bundle. PasoFi's website is as
// far away as PasoFi itself, so the note leads there only after an answer.
else if(paid){plain();location=link}
else if(free)begin();else plain()}
function ask(word){
if(!tries)check();
var x=new XMLHttpRequest();
x.open('POST','/login');x.timeout=20000;x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
x.ontimeout=function(){answer(word,'')};
x.onerror=function(){known?answer(word,''):plain()};
x.onload=function(){
var said=/data-error="([^"]+)"/.exec(x.responseText);
// When the line is back, the router forgets waiting phones, and answers with a page that is
// not ours. That is no answer either.
if(x.responseText.indexOf('Connected</title>')<0)return answer(word,said?said[1]:'already');
try{sessionStorage.on=Date.now()}catch(e){}
location.replace('/status')};
x.send('username='+word+'-'+main.getAttribute('data-mac')+'&password=')}
var error=main.getAttribute('data-error'),to,on;
try{to=sessionStorage.to;delete sessionStorage.to;on=sessionStorage.on}catch(e){}
// PasoFi's website sent this phone here to learn which hotspot it is. Our link names it.
if(location.hash==='#connect'){check();location.replace(link)}
// Never by itself after a refused sign-in, nor again at once if a connection did not hold.
// But if the router was busy, nobody has refused anything. And if alogin.html ended a running
// connection for that sign-in (to), this phone must not stay offline: it asks for its bundle.
// A sign-in from PasoFi's pages came back with PasoFi's own words: nothing to ask first.
else if(/^PF:/.test(error))answer('start',error);
else if(error?to||routerBusy.test(error):!(Date.now()-on<15000))ask(error&&to?'start':'again');
});
})();
