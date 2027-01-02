// Runs inside the network container: does the controller reach the routers? Prints the HTTP status only.
const https = require('https'), fs = require('fs');
for (const r of JSON.parse(fs.readFileSync('/run/secrets/routeros_routers'))) https.get(r.url + 'ip/hotspot/active', { ca: fs.readFileSync(r.caFile), auth: r.username + ':' + r.password, timeout: 5000 }, s => { s.resume(); console.log(r.nasId.slice(-1), s.statusCode); }).on('error', e => console.log(r.nasId.slice(-1), e.code)).on('timeout', function () { this.destroy(); });
