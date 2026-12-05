# Pasofi Epson print worker

Run the worker on an outlet computer or service host with Node.js 24 and access to a protected Epson TM‑T20IV Ethernet printer. Pasofi agent devices send jobs to the Pasofi queue. The worker claims jobs over outbound HTTPS and submits each one directly to the configured printer. One worker account serves one printer. Several authorised agent devices can share that printer.

| Source | Destination | Required access |
| --- | --- | --- |
| Outlet worker | `pasofi.mobile.onesa.eu` | Outbound TCP 443 with TLS verification |
| Outlet worker | Exact reserved private Epson address | TCP 80 on the protected outlet network |
| Public PasoFi or PasoFi-IoT client | Epson and outlet worker | Blocked by outlet network policy |

The worker listens on no ports. Enable the printer's ePOS-Print XML service according to the Epson installation instructions and use direct printing. Verify the model, enablement and paper setting on the actual unit. Epson TM intelligent device spoolers use different acknowledgement semantics and are outside this adapter. This integration is designed for the Ethernet model. [TM‑T20IV Technical Reference Guide](https://files.support.epson.com/pdf/pos/bulk/tm-t20iv_trg_en_rev_d.pdf) · [ePOS‑Print XML User’s Manual](https://files.support.epson.com/pdf/pos/bulk/epos-print_xml_um_en_revk.pdf)

## Set up one outlet printer

1. Reserve the printer's IPv4 address on the protected outlet network. In Pasofi's staff printer settings, register the matching outlet, printer address and paper width using the Epson Ethernet transport.
2. With a recent administrator MFA session, issue a credential for this printer. Save the returned token on one line in a private file owned by the account running the worker. Use user-only file permissions for both the credential and configuration on Linux and macOS, such as mode `0600`. On Windows, restrict the file and containing folder ACLs to the dedicated service account and designated administrators. The worker checks POSIX ownership and permissions. Restart it after replacing a credential.
3. Store the configuration outside the repository. Substitute the actual UUIDs, address and local credential path for the example values below. Match the physical paper guides and settings to `paperWidth` in both the worker and Pasofi. `deviceId` defaults to `local_printer`.

```json
{
  "printerId": "c174fd65-db3a-40c1-bc59-43024b619848",
  "siteId": "f7f479d2-56b5-48f5-8938-d33d06906dc8",
  "address": "192.168.10.21",
  "deviceId": "local_printer",
  "paperWidth": 58,
  "tagline": "More from every connection.",
  "support": "+263 715 092 221",
  "timeZone": "Africa/Harare",
  "tokenFile": "/var/lib/pasofi-print/worker.token"
}
```

4. From the repository root, check the Epson XML service. `--status` uses an empty printer request and does not read the cloud credential or consume a queue job.

```sh
node pasofi-backend/local-tools/print-worker/worker.mjs /var/lib/pasofi-print/worker.json --status
```

5. Run the worker under the outlet host's service supervisor. Use `--once` to process at most one claim during a test. With no option, the worker continues polling and finishes its current operation before stopping on SIGINT or SIGTERM.

```sh
node pasofi-backend/local-tools/print-worker/worker.mjs /var/lib/pasofi-print/worker.json
```

6. Submit a test receipt from the staff workspace and compare the queue result with the paper in hand. Then use an approved QA cash-paper sale to check the layout, QR and captive portal redemption on the actual printer and customer network. The test job carries no payment or voucher.

## Outcomes

| Queue outcome | Interpretation |
| --- | --- |
| Confirmed | The direct Epson response reports print completion. |
| Failed | The configuration was rejected, the printer could not be contacted, or Epson reported a fault such as paper out or cover open. An Epson fault can follow a partial print. |
| Unknown | The worker cannot verify completion. Check the physical output before requesting an authorised reprint. |

A timed-out or interrupted print submission is sent only once. The worker can retry reporting an identical result to Pasofi. A worker crash or unacknowledged result can leave an outstanding lease that the server marks unknown when it expires. The staff workspace's last-seen timestamp indicates a cloud poll from the worker. The device status reflects conclusive printer results.

Cash-paper receipts use the recorded sale terms and original voucher. Duplicate copies requested as reprints carry a duplicate mark, and QA simulated sales carry a demo mark. The voucher and QR go only to the scoped job and its pinned printer. Worker logs contain event names, queue job references and result codes. Protect the printed receipt as the voucher itself.

Run the loopback transport and renderer checks without hardware or service credentials.

```sh
node --test pasofi-backend/local-tools/print-worker/worker.test.mjs
```
