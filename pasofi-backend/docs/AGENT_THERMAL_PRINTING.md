# Agent thermal receipt printing

Printing is optional after the sale succeeds and the voucher is issued. Agents can sell and customers can redeem without setting up a printer. Automatic queuing starts off and requires an agent to opt in on each sale. An agent can give an issued voucher to a walk-in customer privately without requiring a customer account, app, phone number or mobile data. Start hardware setup with an Epson TM-T20IV Ethernet and one approved outlet workstation. Use the existing [cash sales workflow](AGENT_CASH_WORKFLOW.md) for staff approval, assigned stock, shifts and refunds.

## Install the Epson TM-T20IV Ethernet

1. Check the exact model and interface label. Connect the Ethernet printer to the outlet's protected printer port. Load the receipt roll and close the cover. Match the physical roll, printer setting, operating-system queue and PasoFi paper width. For 58 mm, fit Epson's narrow-paper guide and set that width using the manufacturer's utility. Dedicate a TM-T20IV to 58 mm once it has printed on that width. Use a separate 80 mm unit to qualify both sizes. [Epson technical reference](https://files.support.epson.com/pdf/pos/bulk/tm-t20iv_trg_en_rev_d.pdf)
2. Read the printer's wired IP address from its network status sheet or the outlet DHCP lease table. Reserve the address against the wired adapter. Use the printer's approved local setup utility if a network setting needs changing. Record which protected port and queue belong to this printer. [Epson technical reference](https://files.support.epson.com/pdf/pos/bulk/tm-t20iv_trg_en_rev_d.pdf)
3. On Windows, install Epson's Advanced Printer Driver for the exact TM-T20IV model and Windows architecture. In the Epson setup or **Settings → Bluetooth & devices → Printers & scanners**, add the network printer using its reserved address and the vendor's supported port settings. Give the queue a name that identifies the outlet. [Epson driver downloads](https://download-center.epson.com/) · [Windows printer setup](https://support.microsoft.com/en-us/windows/hardware/printer/add-or-install-a-printer-in-windows)
4. On macOS, install the Epson driver for your macOS release and model where supported. In **System Settings → Printers & Scanners**, add the printer by **IP**, select the supported protocol and choose the correct driver under **Use**. Check the queue's paper size and defaults. [Epson driver downloads](https://download-center.epson.com/) · [Mac printer setup](https://support.apple.com/guide/mac-help/add-a-printer-list-mac-mh14004/mac)
5. Print a test page or vendor test receipt from the local queue. In PasoFi **Printer settings**, select the outlet and add a **System print dialog** profile with the matching width and one copy. New profiles start disabled. To use the printer, check **Use this printer at this outlet** and save, or choose **Connect** for a saved profile. Select **Print test receipt** and choose the installed Epson queue in the system dialog. Check the preview and the physical slip for clipping, legible text and a clean paper cut. Leave automatic queuing off during this test.

## Print and hand over a paid voucher

1. Sign in to [PasoFi staff](https://pasofi.mobile.onesa.eu/admin) with the approved agent account. On **Sell**, choose the bundle under **Or sell a new voucher** and check the outlet under **Selling at**. With the correct cash shift open, receive the exact quoted cash and select **Confirm cash and issue voucher**.
2. The receipt opens after the sale; later it is under **Recent sales → View receipt**. Select a **Receipt printer** and choose **Print receipt** if the customer wants a slip. In the system dialog, select the installed Epson queue and matching receipt size, use actual size if available, and turn off browser headers and footers. Keep the system dialog at one copy when PasoFi already renders the configured copies. Collect the slip at the printer and check the amount, location, voucher and QR before giving it to that customer.
3. The customer joins **PasoFi** and enters the code under **Redeem a voucher**. If they scan the receipt QR, the captive portal opens with the voucher code filled in for confirmation. Keep mobile data off when verifying pre-login access. After redemption, complete the usual hotspot connection and verify access under the purchased terms. The captive portal and redemption API must be reachable on that site's pre-login network. [Dedicated captive portal](../infra/production/HOTSPOT_PORTAL.md) · [Physical hotspot acceptance](TWO_SITE_HOTSPOT_ACCEPTANCE.md)

The initial thermal workflow covers confirmed paper cash receipts. Qualify Fixed and Unlimited independently as each becomes available at the outlet. Extend this same check to digital payments and wallets when their verified paid voucher is supported by the print workflow. The slip is an ordinary payment receipt. Use the approved fiscal process for any required fiscal tax receipt. [Paid invoices and fiscal guidance](PAID_INVOICES.md)

## Share a paid voucher

On a private receipt with a valid issued voucher, **Send voucher** starts unchecked. If the customer wants the code sent, check it and choose **Email** or **WhatsApp**. Enter and verify the customer’s email address or WhatsApp number, then select **Copy voucher message**. Choose **Open email draft** or **Open WhatsApp**, review the recipient in the external app, paste the message and send it there. The link opens the recipient without including the voucher code. PasoFi confirms copying the message and cannot verify that the agent sent it or that the customer received it. **Copy voucher** and **Print receipt** are available as separate actions. Open the invoice PDF for a payment record.

## Set outlet preferences

Open **Printer settings**, select the outlet and choose **System print dialog** or an enrolled Epson outlet printer. Set the paper width and one to five copies. If the outlet uses a default, enable that profile and select **Default printer**. PasoFi remembers the outlet settings, and the system dialog lists the queues installed on the current device. Complete **Print test receipt** before selecting **Offer automatic queuing for a paid walk-in receipt when the agent opts in during the sale** on the default printer.

With that preference enabled, each new walk-in sale shows **Queue receipt print after this sale** unchecked. Check it before confirming payment to queue a print after the sale commits and issues the voucher. Retrying a saved sale can recover the original voucher. The retry leaves automatic queuing off. For a queued system job, choose **Open print dialog** on the receipt. An enrolled Epson worker dispatches its existing queued jobs. Check any pending jobs before choosing **Disconnect** or **Remove printer**.

## Protect the outlet printer

- Place the printer on a protected outlet printer segment. Permit printing only from enrolled workstation addresses or the outlet print worker. Permit printer administration from approved local administrators. Restrict each path to the device's configured ports. Keep inbound WAN forwarding and public printer administration disabled.
- Keep both sites' customer **PasoFi** networks outside the printer and administration segments. A captive login must not grant access to printer, spooler or setup ports. Keep general **PasoFi-IoT** devices outside the printer segment too. Wi-Fi client isolation may prevent an agent device from reaching a printer on the same SSID. Use the protected workstation or worker route and verify it locally.
- For an operating-system queue, allow the actual locally configured driver protocol to that one printer. For the Epson worker below, allow only its printer connection and HTTPS to PasoFi. Keep discovery within the allowed local network. Use a reserved IP or an installed queue when automatic discovery is unavailable.
- Let agents use their assigned outlets and receipts. Check outlet access server-side when qualifying the workflow. Treat paper and QR codes as private bearer vouchers until redeemed. Keep voucher codes, worker credentials, payment details and print payloads out of logs, screenshots and support tickets.

## Phone, tablet and other printer compatibility

| Device or printer | Supported route to check |
| --- | --- |
| Windows PC or Mac | Use the staff page and the installed local queue. Ethernet, Wi-Fi, Bluetooth or USB depend on the exact model, driver and operating system. |
| iPhone or iPad | Open PasoFi staff in the system browser and sign in with MFA. For manual printing, open the authorized receipt in a viewer with a print action and select an AirPrint-compatible printer on the permitted network. [Apple print setup](https://support.apple.com/en-gb/109349) With `PASOFI_NETUM_PRINT_ENABLED`, **Print with PasoFi** sends a 58 mm receipt from the PasoFi app to a NETUM NT-1809 or NT-1809DD over Bluetooth. [iPhone NETUM route](../../pasofi-frontend/mobile/ios/netum/README.md) |
| Android phone or tablet | Use the staff page and select the printer in the Android print service. Install the manufacturer's compatible print service where required. [Printing from Chrome on Android](https://support.google.com/chrome/answer/1069693?co=GENIE.Platform%3DAndroid) With `PASOFI_NETUM_PRINT_ENABLED` and `PASOFI_NETUM_ANDROID_PRINT_ENABLED`, **Print with PasoFi** sends a 58 mm receipt from the PasoFi app to a NETUM NT-1809 or NT-1809DD over Bluetooth. [Android NETUM route](../../pasofi-frontend/mobile/android/netum/README.md) |
| Epson TM-m30III | Check the exact interface variant and supported Epson driver or print service. Match the hardware 58 mm guide or 80 mm roll before qualifying the output. [Epson technical reference](https://files.support.epson.com/pdf/pos/bulk/tm-m30iii_trg_en_revb.pdf) |
| Star Micronics mC-Print3 | Check the generation, exact model, interface and supported driver or print service before installing its queue. [Star model checks](https://www.star-m.jp/products/s_print/mcprint3/manual/en/description/confirmedModels.htm) |
| Generic ESC/POS | Use a compatible local driver or approved print service. Physically check the printable width, character rendering, QR and cut behavior for the exact device. |

On production-configured Android and iOS builds, **Staff sign-in** under **Account** or **Help** opens the staff workspace in the device browser. Complete the staff sign-in there. An agent can use an enrolled outlet worker even if the device has no direct route to the printer. [Native build and device checks](../../pasofi-frontend/mobile/NATIVE_BUILDS.md#agent-sales-and-receipt-printing)

## Set up the optional Epson outlet worker

Use the system dialog for the first hardware test. For a shared Epson queue, use an approved local host with Node.js 24. Verify that the exact TM-T20IV Ethernet unit supports ePOS-Print XML and that ePOS-Print is enabled. [Epson technical reference](https://files.support.epson.com/pdf/pos/bulk/tm-t20iv_trg_en_rev_d.pdf)

1. In **Printer settings**, select the outlet. Add a printer using **Epson ePOS through outlet worker**, its reserved private IPv4 address and the matching paper width. An approved administrator with MFA selects **Set up print worker**, then **Create worker credential**. This replaces any previous worker credential for that printer. Save the one-time credential directly to a private, single-line file.
2. Save the worker JSON using **Printer ID** for `printerId` and **Outlet ID** for `siteId` from the one-time setup card. Enter the reserved private IPv4 for `address` and the number `58` or `80` for `paperWidth`. Supply the current `tagline`, `support` contact, the outlet IANA `timeZone` such as `Africa/Harare`, and the absolute `tokenFile` path. Set `deviceId` when the printer uses a value other than `local_printer`. On POSIX, create both files under the worker account with owner-only permissions such as `0600`. On Windows, restrict both files to that account and authorized administrators using local ACLs. [Worker configuration](../local-tools/print-worker/README.md)
3. Allow the worker outbound HTTPS to `pasofi.mobile.onesa.eu` on TCP 443 and the one printer's protected ePOS address on TCP 80. The worker runs locally and makes outbound connections. From the repository root, run the status check, then queue a **Print test receipt** and run one worker cycle.

   ```sh
   node pasofi-backend/local-tools/print-worker/worker.mjs /absolute/private-config.json --status
   node pasofi-backend/local-tools/print-worker/worker.mjs /absolute/private-config.json --once
   ```

4. `--status` checks the local Epson connection. `--once` processes at most one queued job. Run the same command without either option for ongoing dispatch on the approved outlet host. Use one running worker per printer and check **Print history** after the trial job.

Compare the observed slip with **Print history**. Check the last device report and its timestamp when diagnosing connectivity. **Confirmed by printer** requires a completion acknowledgement from the directly connected Epson. A spooler acknowledgement alone stays **Unconfirmed**. Inspect the paper and scan the voucher to verify the hardware output.

## Recover a print without reselling

Open the existing paid receipt and its **Print history**. Check the physical slip and the operating-system print queue whenever the application reports an unconfirmed outcome. The system dialog cannot verify that paper came out. **Print test receipt** checks the printer without creating a sale.

**Queued** means the request was saved for dispatch. **Printing** means dispatch started. **Failed** records a verified failure. **Unconfirmed** requires the operator to check the output or spooler before choosing an explicit duplicate. For a queued system job, select **Open print dialog** to submit the existing request.

| Symptom | Recovery |
| --- | --- |
| Printer missing from the dialog | Check power, cable, the approved segment and the reserved address. Open the installed queue or add it by IP using the model's driver. |
| Error light, cover open or paper out | Load the matching roll, close the cover and clear the device error. Inspect any spooler job and paper output before requesting another print. |
| Network or Bluetooth interrupted | Restore the approved connection. For Bluetooth, reconnect through the supported OS driver or print service. Recheck pending output before sending another copy. |
| Blank, clipped or unreadable QR | Verify the roll orientation, guide, printer paper setting and dialog scale. Run a test slip, then use an explicit duplicate of the original receipt if needed. |
| Unconfirmed, timeout or restart | Inspect paper and any pending jobs first. If a replacement is required, select **Reprint receipt** for the original sale, then **Confirm duplicate copy**. |

A reprint uses the same transaction and voucher and is marked as a duplicate. If paper is unavailable, give the existing voucher to the customer privately. Use the invoice PDF for paid evidence. A thermal slip saved to PDF from the system dialog can contain the voucher and needs the same private handling as the printed slip. Resolve an uncertain payment through the original saved sale request. [Cash sale recovery](AGENT_CASH_WORKFLOW.md#lost-responses-and-corrections)

## Physical acceptance and evidence

Use the approved PasoFi QA agent, customer and administrator. Record the outlet, printer model and firmware, OS version, transport, paper width, app build, job outcome and the observed paper result. Use a sanitized receipt reference and keep the voucher itself private.

- Leave printing off and complete an approved sale without a configured printer. Verify the voucher is available and the queue stays empty. With a default printer configured to offer automatic queuing, verify each new sale starts unchecked, an opt-in paid sale queues one job and retrying the saved sale creates no additional job. Verify an unpaid sale cannot create a receipt print.
- At Kuwadzana and Goromonzi, run a confirmed paper sale through the actual Epson Ethernet printer and the local system dialog. Verify the amount, printed voucher, QR, outlet, duplicate mark and legibility on each approved paper width. Verify failed printing preserves the paid sale and rejects duplicate payment and voucher creation.
- Test **Send voucher** using approved contacts for both Email and WhatsApp. Confirm the control starts off, the channels are mutually exclusive, and neither launch URL contains the voucher code. Confirm the operator can paste into the correct external draft, and only the external app shows a sent message.
- Give the voucher to a phone on that outlet's customer Wi-Fi with mobile data off and no signed-in PasoFi customer session. Verify both manual entry and QR on separate controlled vouchers, then verify paid access, accounting and cutoff. Repeat each supported offer and payment path before qualifying it.
- Check a second authorized agent device on the same outlet printer, concurrent sales, saved print settings, and reload with an outstanding job. Confirm an unassigned agent cannot see or print the outlet's receipts and a guest cannot reach printer or admin ports before or after captive login.
- Exercise missing paper, cover open, offline printer, timeout, network reconnect and explicit reprint. Match the audit trail to actual output. Verify iPhone, iPad and Android entry and print service selection alongside Windows and macOS where the outlet uses them. Where agents use NETUM printers, run the bench steps for each app and record that the app reports **submitted**, never printed.

Record software results and observed hardware results separately. Release each hardware and site combination after an actual printed voucher redeems successfully over that site's customer path.
