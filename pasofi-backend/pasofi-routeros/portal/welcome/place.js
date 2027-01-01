// What login.js says for three of PasoFi's words. It is a file of its own, because a router page is
// small. Without it, login.js still shows the page with everything that can be done there.
// Places on a bundle: the button asks for one with "take", or opens PasoFi's website.
function place(said,offer,link){
var n=/^PF:phones=(\d)/.exec(said);
if(n)offer('Your bundle is in use on '+(n[1]>1?n[1]+' phones.':'another phone.'),n[1]>1?'Move it here, and the phone that came online last goes offline.':'Move it here, and the other phone goes offline.','Move my Wi-Fi to this phone','take');
else if(said==='PF:code')offer('Your next bundle is ready.','Sign in, or enter the code of that bundle.','Open PasoFi',link);
else return false;
return true}
function usedUp(add,app,free,begin){
var pop=add(document.body,'pop','<div role="dialog" aria-modal="true" aria-labelledby="up"><h2 id="up" tabindex="-1">Your bundle is used up</h2><p>Buy another bundle or redeem a voucher to get back online.</p><a class="button" href="'+app('bundles')+'">Buy another bundle</a><a class="button secondary" href="'+app('voucher')+'">Redeem voucher</a>'+(free?'<button class="secondary">Start my free time</button>':'')+'<button>Close</button></div>'),b=pop.querySelectorAll('button');
document.querySelector('#up').focus();
b[b.length-1].onclick=function(){pop.remove()};
if(free)b[0].onclick=function(){pop.remove();begin()}}
