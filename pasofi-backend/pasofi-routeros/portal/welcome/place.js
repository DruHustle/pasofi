// The two answers about places on a bundle, for login.js. Its own file, because a router page is small.
function place(said,offer,ask,link){
var n=/^PF:phones=(\d)/.exec(said);
if(n)offer('Your bundle is in use on '+(n[1]>1?n[1]+' phones.':'another phone.'),n[1]>1?'Move it here, and the phone that came online last goes offline.':'Move it here, and the other phone goes offline.','Move my Wi-Fi to this phone',function(){ask('take')});
else if(said==='PF:code')offer('Your next bundle is ready.','Sign in, or enter the code of that bundle.','Open PasoFi',function(){location=link});
else return false;
return true}
