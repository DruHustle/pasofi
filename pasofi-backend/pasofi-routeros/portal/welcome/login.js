// Before free time starts, login.html asks PasoFi whether this phone has a bundle, and says
// why if it cannot go online. The question is an ordinary sign-in in the background; its
// answer is the router's next page.
(function(){
var d=document,root=d.documentElement,tries=0;
function q(s){return d.querySelector(s)}
root.className='js';
d.addEventListener('DOMContentLoaded',function(){
root.className='';
var main=q('main'),title=q('h1'),text=q('.hero p'),free=q('#welcome'),was=[title.innerHTML,text.innerHTML],link=q('#bundle').href,nas=/nas=[\w-]+/.exec(link);
function app(page){return link.split('#')[0]+'#'+page+(nas?'?'+nas[0]:'')}
function say(a,b,look){title.textContent=a;text.textContent=b;main.className=look}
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
if(said==='PF:wait'&&tries++<8){say('Reconnecting your bundle.','This can take a minute.','busy');setTimeout(ask,6000,word);return}
tries=0;
var start=function(){ask('start')},paid;
try{paid=localStorage.paid;delete localStorage.paid}catch(e){}
if(said==='PF:used-up')usedUp();
else if(said==='PF:next')offer('Your next bundle is ready.','Start it when you want to go online.','Start my next bundle',start);
else if(said==='PF:paused')offer('Your bundle is waiting.','Tap Connect to go online.','Connect',start);
else if(said==='PF:review')offer('Please call PasoFi.','We will look at your bundle with you.','Call PasoFi');
else if(said==='PF:wait'||word==='start')offer('Not connected yet.','Try again or ask a PasoFi agent for help.','Try again',function(){ask(word)});
// No bundle known here, or no answer. status.js leaves a note on a phone with a bundle.
else if(paid){plain();location=link}
else if(free)begin();else plain()}
function ask(word){
if(!tries)say('Checking for your bundle…','This takes a moment.','busy');
var x=new XMLHttpRequest();
x.open('POST','/login');x.timeout=20000;x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
x.onerror=x.ontimeout=plain;
x.onload=function(){
var said=/data-error="([^"]+)"/.exec(x.responseText);
// When the line is back, the router forgets waiting phones, and answers with a page that is not ours.
if(x.responseText.indexOf('Connected</title>')<0)return answer(word,said?said[1]:'PF:wait');
try{sessionStorage.on=Date.now()}catch(e){}
location.replace('/status')};
x.send('username='+word+'-'+main.getAttribute('data-mac')+'&password=')}
// Never by itself after a refused sign-in, nor again at once if a connection did not hold.
try{sessionStorage.removeItem('to');if(Date.now()-sessionStorage.on<15000)return}catch(e){}
if(!main.getAttribute('data-error'))ask('again');
});
})();
