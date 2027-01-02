// The books after a trial: PasoFi's sales, bundles and connections against each other, and every connection against the packets that the router really sent.
//  1. Connections from an earlier start of the lab, whose packets went with the old router container, are not compared with packets
//     (earlier.json, written by "cases.mjs prepare"). All other questions are asked about them too.
//  2. Trials may run side by side, so a difference counts only if it is still there ten seconds later.
//  3. A customer whom a trial has put on hold on purpose stands in holds.txt while that lasts.
//  4. The router says three times within six seconds that a connection is over, and then never again. If the way to the ledger was cut all that time
//     (away.txt, written by the trial), PasoFi closes the connection with the last numbers it has. That is its rule, in the customer's favour, and the
//     line of the books says how much it was. An end that PasoFi has answered must stand in the books.
import { existsSync, readFileSync } from 'node:fs'; import { join } from 'node:path';
import { rows, check, sleep, notes, packets, totals } from './helpers.mjs';
export { packets, totals };
const list = (f, what) => existsSync(join(notes, f)) ? what(readFileSync(join(notes, f), 'utf8')) : [];
function look(name, holds) {
  const q = {
    onHold: `SELECT left(customer_id::text,8) c,reason FROM network_account_holds`,
    anomalies: `SELECT left(customer_id::text,8) c,left(id::text,4) g,state FROM access_grants WHERE accounting_anomaly`,
    tooManyPhones: `SELECT left(g.entitlement_id::text,8) e,count(*) n,max(e.phones) p FROM access_grants g JOIN purchase_entitlements e ON e.id=g.entitlement_id WHERE g.state IN ('pending','active') GROUP BY 1 HAVING count(*)>max(e.phones)`,
    twoOnePhone: `SELECT left(customer_id::text,8) c,count(*) n FROM access_grants WHERE state IN ('pending','active') AND NOT shared GROUP BY 1 HAVING count(*)>1`,
    usedIsNotCharged: `SELECT left(e.id::text,8) e,e.bundle_id b,e.consumed_bytes::bigint used,coalesce(sum(g.charged_bytes),0)::bigint charged FROM purchase_entitlements e LEFT JOIN access_grants g ON g.entitlement_id=e.id GROUP BY e.id HAVING e.consumed_bytes<>coalesce(sum(g.charged_bytes),0)`,
    overAmount: `SELECT left(id::text,8) e,consumed_bytes::bigint u,byte_limit::bigint b FROM purchase_entitlements WHERE consumed_bytes>byte_limit`,
    // charged less than reported is right only at the end of the data: own limit reached, or the shared bundle empty
    chargedIsNotReported: `SELECT left(g.id::text,4) g,g.charged_bytes::bigint charged,(upload_high+download_high)::bigint seen,reserved_bytes::bigint r FROM access_grants g JOIN purchase_entitlements e ON e.id=g.entitlement_id WHERE charged_bytes<>upload_high+download_high AND NOT (charged_bytes<upload_high+download_high AND (charged_bytes=reserved_bytes OR e.consumed_bytes=e.byte_limit))`,
    stopDiffers: `SELECT left(id::text,4) g,stop_upload,upload_high,stop_download,download_high FROM access_grants WHERE stop_received_at IS NOT NULL AND (stop_upload<>upload_high OR stop_download<>download_high)`,
    voucherTwice: `SELECT source_voucher_id v,count(*) n FROM purchase_entitlements WHERE source_voucher_id IS NOT NULL GROUP BY 1 HAVING count(*)>1`,
    redeemedWithoutBundle: `SELECT left(v.id::text,8) v FROM issued_vouchers v WHERE v.state='redeemed' AND NOT EXISTS(SELECT 1 FROM purchase_entitlements e WHERE e.source_voucher_id=v.id)`,
    bundleForUnredeemed: `SELECT left(v.id::text,8) v,v.state FROM issued_vouchers v JOIN purchase_entitlements e ON e.source_voucher_id=v.id WHERE v.state<>'redeemed' AND e.revoked_at IS NULL`,
    saleWithoutOneVoucher: `SELECT left(s.id::text,8) s,count(v.id) n FROM agent_sales s LEFT JOIN issued_vouchers v ON v.sale_id=s.id AND v.state<>'revoked' GROUP BY s.id HAVING count(v.id)>1`,
    pairingTwice: `SELECT sale_id s,count(*) n FROM receipt_pairings WHERE sale_id IS NOT NULL GROUP BY 1 HAVING count(*)>1`,
    stuck: `SELECT left(customer_id::text,8) c,left(id::text,4) g,state,to_char(issued_at,'HH24:MI:SS') at FROM access_grants WHERE state='uncertain' AND coalesce(last_accounting_at,issued_at)<now()-interval '5 minutes'`,
    // A bundle that runs must not have been sold with more phones than it has.
    phonesLost: `SELECT left(e.id::text,8) e,e.phones,s.phones sold FROM purchase_entitlements e JOIN issued_vouchers v ON v.id=e.source_voucher_id JOIN agent_sales s ON s.id=v.sale_id WHERE e.phones<s.phones`,
  }, out = {}, old = new Set(list('earlier.json', JSON.parse));
  for (const [k, sql] of Object.entries(q)) { let x; try { x = rows('prepaid', sql); } catch (e) { x = [{ error: e.message.slice(0, 200) }]; } x = x.filter(y => !holds.includes(y.c)); if (x.length) out[k] = x; }
  const g = rows('prepaid', `SELECT id,upload_high::bigint u,download_high::bigint d,octet_labels_reversed rev,state,stop_received_at IS NOT NULL stopped FROM access_grants`), p = packets(), differ = [], cuts = list('away.txt', t => t.split('\n').filter(Boolean).map(l => l.split(' ').map(Number))); let same = 0, later = 0, before = 0, unheard = 0, free = 0;
  // The packets are read after the books, so the router may be ahead of an open connection, never behind it.
  for (const x of g) { const y = p.get(x.id), sum = Number(x.u) + Number(x.d); if (!y) { if (old.has(x.id)) before++; else if (sum > 0) differ.push([x.id.slice(0, 4), 'no packet', x.u, x.d]); continue; }
    const [u, d] = x.rev ? [y.out, y.in] : [y.in, y.out]; if (Number(x.u) === u && Number(x.d) === d) same++; else if (Number(x.u) <= u && Number(x.d) <= d && (x.state !== 'closed' || old.has(x.id))) later++;
    else if (Number(x.u) <= u && Number(x.d) <= d && !x.stopped && y.stops.length > 1 && cuts.some(([from, to]) => y.stops.every(t => t >= from && t <= to))) { unheard++; free += u + d - sum; }
    else differ.push([x.id.slice(0, 4), x.state, 'books', Number(x.u), Number(x.d), 'router', u, d]); }
  if (differ.length) out.notWhatTheRouterSent = differ; return { out, same, later, before, unheard, free };
}
export async function fullBooks(name) {
  let r; for (let i = 0; i < 4; i++) { r = look(name, list('holds.txt', t => t.split('\n').filter(Boolean))); if (!Object.keys(r.out).length) break; await sleep(10); }
  const ok = !Object.keys(r.out).length; check(ok, `BOOKS ${name}`, ok ? `${r.same} connections equal to the router's own packets to the byte${r.later ? `, ${r.later} a report behind` : ''}${r.before ? `, ${r.before} from an earlier start without packets` : ''}${r.unheard ? `, ${r.unheard} ended while the ledger was cut off: ${r.free} bytes were never heard of and are not charged` : ''}; ${totals()}` : JSON.stringify(r.out).slice(0, 1800)); return r.out;
}
