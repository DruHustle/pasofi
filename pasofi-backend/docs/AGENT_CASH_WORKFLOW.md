# Agent cash sales and customer usage

## Intended outcome

A customer pays an approved agent the published cash price, receives a paired private receipt or a paper voucher, redeems it into their customer session and sees the queued allowance. The paper option needs no customer app, pairing code or phone number. After a successful hotspot connection, the customer sees recorded usage and remaining data update automatically. Cash sale, voucher redemption and network connection are distinct events with their own evidence.

This is the primary customer workflow while direct provider and bank integrations are being qualified. It works without online checkout or SMS. Source tests exercise it against isolated services; production still requires enrolled staff, published commercial terms and a qualified router/deployment.

## Set up the sales location

An administrator completes password and authenticator sign-in, approves the agent application, assigns the agent's site and allocates published bundle inventory. Pending, suspended or unassigned staff cannot issue sales for that site. The service resolves the current staff role and scope for each authorized action; the UI is not the authority.

The published bundle defines the integer minor-unit cash price, currency, byte allowance, validity and start-by policy. The operator configures the allowed cash currencies in `PAMOFI_CASH_CURRENCIES`; the current monetary representation supports currencies with two decimal minor units. Existing installations default to USD until this setting is explicitly changed. The server snapshots these terms and the commission when the sale commits. An agent cannot submit an arbitrary price, commission or allowance. Stock is debited in the same database transaction that creates the sale, voucher, private receipt association and outbox event.

## Onboard chosen agents before launch

The owner can prepare staff and stock while customer sales are paused. Open **Staff → Staff approvals → Onboard your agents** and copy the application link (`https://pasofi.mobile.onesa.eu/#staff?apply=1`). Share it directly with the people you have selected. Each person creates their own password and enrolls their authenticator; the link itself grants no access and the application does not send an invitation email.

Refresh staff records, verify the applicant, choose **Review access**, select the **Agent** role, assign the appropriate sites, enter the approval reason and save. An applicant without an enrolled authenticator cannot be approved. A paused location can be assigned in advance; it remains unavailable for inventory allocation and sales until the location is enabled and commissioned. Never ask an agent for their password or authenticator code.

Under **Inventory**, choose the approved agent, an active assigned location, a published bundle, quantity and reason. Allocation requires an administrator with MFA and is safe to retry with the saved request. It authorizes stock only: it creates no payment, voucher or customer Internet access. The service also accepts several bundles for one agent in a single request, which is saved completely or not at all, and can take stock back with a reason (`POST /v1/admin/inventory/returns`). Taking back never goes below zero, is recorded in the same audit list as `inventory.return` and still works after an agent has left. The agent signs in again after approval and can inspect their own assigned stock while sales remain paused. Check the first real sale only after the site passes commissioning and sales are enabled.

## Customer and agent steps

1. **Choose the bundle.** The customer opens a published bundle or asks the agent to show the available bundles and prices. In the browser, the “Pay an agent” area remains available when online checkout is disabled. Confirm that the agent has the correct site and stock before taking cash.
2. **Choose the receipt.** For a paired private receipt, the customer selects a bundle, creates a short-lived pairing code, and shows it to the agent. The code belongs to the customer's session and snapshots the published price, allowance and validity. The customer's checkout needs no location selection. The customer can cancel an unpaid code until the agent confirms the sale. A customer without an app or data connection can ask for a paper voucher where paper receipts are available: the agent picks the bundle under **Or sell a new voucher**.
3. **Confirm cash and issue.** The agent uses an approved selling location where they have an open cash shift and stock in the selected bundle. On **Sell**, select **Scan voucher or customer’s code**, or type the code and select **Check code**. The scan button is there from the first moment, also while the page is loading or after a lost connection; a code scanned early is kept and checked as soon as the page is ready. PasoFi verifies the agent's location, shift, stock and quoted terms, then shows only that sale: the exact price, the location, the cash confirmation and one button. For paper delivery, choose the bundle under **Or sell a new voucher**. **Scan another** leaves a sale that has not been confirmed and opens the camera for the next code. With none of the bundle left, the page says not to take cash and offers no confirmation; **Check again** reads the stock again. Opening a shift from **Sell** returns to the sale and checks the code again. Confirm the price with the customer before taking cash, then select **Confirm cash and issue voucher**. PasoFi records the authorizing agent and selling location on the sale and receipt, and debits stock in the same transaction.
4. **Read and hand over the receipt.** A paired customer's open receipt view checks automatically while the pairing is pending. For paper delivery, the voucher opens by itself after the sale, with a QR code the customer can scan from the agent's screen; later the agent finds it under **Recent sales → View receipt**. The agent copies or prints the voucher and hands it only to that customer. The receipt shows the issued bundle, price, allowance, validity, start-by date, sale reference, private voucher and recorded cash confirmation. Check these before redeeming. Anyone holding an unpaired paper voucher can redeem it, so keep the copy private.
5. **Redeem once.** A paired customer selects **Redeem this receipt's voucher**, or reopens the same customer account and chooses **Redeem paid voucher** on the matching invoice. A paper-voucher customer opens **Redeem a voucher** in the PasoFi browser portal and enters the code. No installed app or named account is required: the browser can create an anonymous customer session. To use it on another browser or device, sign up first. The service binds the entitlement to that customer and handles duplicate redemption safely. The new allowance is queued; this does not prove a device is connected or start its validity timer.
6. **Connect when the site is qualified.** The customer requests the temporary hotspot credentials and signs in at the selected site. Validity starts with verified router accounting Start. Both uploaded and downloaded data count against the allowance.

SMS options remain unavailable when delivery is not configured. If SMS is later qualified, submitting a message remains distinct from verified handset delivery. Private paired receipt delivery does not depend on an SMS provider.

Paper issuance does not require a data connection on the customer's device. Redeeming after the free minutes (2 to 10) are over still requires that site's verified pre-login access to the hosted portal and its same-origin API. The paper-sale capability does not establish that network result; ask the agent for help if the portal cannot be opened. Paper delivery sends no SMS. Every sale has a downloadable invoice; the agent opens **Send an invoice (optional)** only for a customer who asks for one.

## Pre-printed voucher cards

Administrators can print voucher cards in advance on plain A4 paper, ten cards
per sheet, so agents can sell without a printer at the counter. Each card shows
the plan, price, allowance, a card serial such as `7K3Q-014`, the 16-character
voucher code and a QR code. The QR opens the PasoFi portal with the code filled
in, as the thermal receipt QR does.

**A printed card is worthless until it is sold.** Redeeming an unsold card is
refused with "This card isn't active yet". The code becomes a normal voucher
only when an agent scans the card and confirms the cash, in the same database
transaction that records the sale, debits the agent's stock and writes the
invoice. A lost or stolen unsold sheet therefore carries no value, and the
administrator can cancel its unsold cards.

1. **Print.** In **Administration → Voucher cards**, choose a published bundle,
   the agent who will hold the sheets (or **Any approved agent**), the number of
   cards (1–500) and a reason. Printing requires a recent check (the device's
   lock, or password and code) and is audited as `voucher_cards.print`. **Print unsold cards** reprints only cards
   that are still unsold; sold and cancelled codes are never shown again.
2. **Sell.** The agent opens their sales screen, selects **Scan voucher
   or customer’s code** and points the phone's rear camera at the card's QR code.
   The same button reads both. If the camera is unavailable, type the voucher code
   printed on the card in the field below it and select **Check code**. Scanning comes first; the sale site can be
   chosen afterwards, and the site used last on that device is filled in. PasoFi checks the card is unsold,
   not cancelled, assigned to this agent (or unassigned) and still on a
   published bundle, then shows the exact price. The bundle comes from the card.
3. **Take the cash and activate.** The agent takes exactly the shown price and
   selects **Confirm cash and activate card**. The same rules as any cash sale
   apply: an open cash shift at the selling site, stock in that bundle, and an
   exact cash attestation. A second scan of the same card, even at the same
   moment on another phone, is refused as already activated.
4. **Hand over.** The customer joins PasoFi Wi-Fi, scans the QR code or enters
   the code under **Redeem voucher**, and connects as with any paper voucher.
   The card's number stays with the sale. Staff can search the sales list for it,
   and looking up a sold card tells the agent who sold it, or an administrator,
   when it was sold and which sale it was. Another agent only learns that it is sold.
5. **Cancel unsold cards.** **Cancel unsold cards** on a batch (with a reason,
   a recent check, audited as `voucher_cards.void`) makes every unsold card on it
   permanently unusable. Sold cards are unaffected.

Card printing and card lookup are blocked on the hotspot portal host; staff
use the regular PasoFi site. The hotspot portal may open the camera only for its
own page, where customers scan a voucher to redeem it. Keep printed sheets out of public view: an unsold
card has no value, but its code becomes the customer's voucher once sold.

Apply migration `049_voucher_cards.sql` and the updated grant manifest
(`voucher_card_batches`, `voucher_cards`) before deploying the prepaid service.
The capabilities `voucherCardPrinting` and `voucherCards` advertise the
features; older clients ignore them.

## Compatibility during rollout

Apply migration `045_agent_cash_pairing_location.sql` before deploying the
updated prepaid service. The new `agentCashPairing` capability enables
bundle-only requests on the existing pairing endpoint. Installed clients can
still send their existing location-bound requests. Previously issued codes and
paid sales keep their original terms. A pending bundle-only code stays usable at
any qualified agent's selling location until one sale commits or the code
expires.

## What cash confirmation proves

New agent inventory sales require a cash attestation containing the exact server price and currency. The service records the authenticated agent, amount and confirmation time. The database enforces immutable tender evidence and prevents a later request from rewriting it. Receipt data labels this as `agent_attestation`.

This is evidence that the agent confirmed receiving cash. Software cannot independently observe physical banknotes. The administrator's operating process must still reconcile the agent's recorded sales, physical cash, commission and inventory. The application does not claim bank settlement or an automated physical cash refund.

## Shifts and reconciliation

Agents open a shift for a site and currency, recording the cash counted in the box (**Cash in your box now**; 0 when it is empty). A new cash sale requires that agent's open shift. One shift per agent/site/currency can be open at a time. Closing locks the same row as sales and refund payouts, so every committed sale is included or the later sale is rejected. Counts, expected amounts, differences and notes become immutable when closed. Sale recovery remains available after closing.

Expected cash equals opening float plus confirmed sales minus recorded cash refunds. Commission accrued on sales and reversed by refunds are shown separately; no assumed commission withdrawal, bank deposit, currency conversion or tax is inserted. Administrators can inspect shifts under **Cash reconciliation**. Reconcile inventory allocations and retained receipts alongside the shift report and document actual handover separately.

`GET /v1/admin/cash-day` adds up one day for administrators, per site and agent and in total. The day follows local time (Africa/Harare). Cash taken counts on the day of the sale and a refund on the day the cash was handed back. A short or over count belongs to the day the shift was closed, and cash in shifts that are still open is shown on its own.

Select **Open shifts only** or **Pending refunds only** to find unfinished work. **Load more shifts** and **Load more refunds** show older records. Agents see their own records and administrators can review records across agents.

The staff list endpoints `GET /v1/staff/cash-shifts` and `GET /v1/staff/cash-refunds` return up to 50 records per page, newest first. Pass `active=true` to filter, and use the returned `nextCursor` value as `before` to fetch the next page with the same filter. A null cursor marks the last page. The optional `limit` accepts 1 through 50.

## Supervisor-controlled refunds and voucher withdrawal

1. The selling agent requests a full cash refund using the sale reference and a reason. The customer and other agents cannot request or confirm it on that agent's behalf.
2. A separate administrator reviews and approves or rejects the request. Approval withdraws a valid voucher or an unused redeemed entitlement. Used, activated, held or unresolved network access cannot be automatically approved: a network/accounting review is required. No partial refund or arbitrary credit is created.
3. If the original shift has closed, open **Cash shifts** and select **Refresh shifts**. When sales are paused or the original currency is no longer offered, select **Open refund shift** for the approved refund at your assigned location. Count the cash in your box in the original currency, enter it under **Cash in your box now** and confirm. A refund-only shift cannot issue vouchers, including after sales resume. Close it after reconciling the cash.
4. The agent's menu shows how many refunds wait for a cash return. With the customer present, the agent selects **Prepare cash return**. This reserves the exact original price against an open shift with sufficient recorded cash. It prevents closing that shift until the return is recorded, and prevents another refund from reserving the same cash.
5. The agent returns the cash once and explicitly confirms the actual amount returned. Only then does the ledger mark the refund paid, reduce expected cash and record the commission reversal. Retry a lost response using the saved request; do not return cash again.

Approved or reserved refunds are liabilities, not proof of physical cash return. Refunded vouchers cannot be redeemed, replaced or redelivered. Original sale and redemption evidence remains. Refunding does not automatically add inventory: an administrator must review and allocate future stock explicitly. Refund events form a SHA-256 chain, verified on reads; runtime database roles can append but cannot edit/delete those events. Retain audit heads with off-host backups to detect later alteration. Database-owner access remains privileged.

Historical committed sales that predate tender evidence remain recoverable with an explicit **unrecorded** method. The application never invents a past cash confirmation or shift for a legacy receipt.

## Lost responses and corrections

The agent browser saves a per-agent idempotency key and the exact request body before submission. If a response is lost or the page reloads, the UI restores that request as **One sale is not confirmed yet** and offers **Check this sale**, which sends it again unchanged. It instructs the agent not to collect cash again. A sale that never left the phone, for example without a signal, is reported as not sent, and nothing is saved. The backend serializes the retry, returns the original committed receipt and does not debit stock or issue another voucher.

Legacy saved bodies are retried unchanged. New cash fields are not appended to a historical request: that would change the original request's meaning. A changed amount, currency, pairing or cash declaration under the same committed key is rejected as an idempotency conflict.

Specific domain rejections such as unavailable stock, an expired pairing or mismatched cash amount occur after replay lookup and roll back the new transaction. Only those known rollback outcomes allow the UI to discard the pending request and correct its details. A network timeout, gateway error or unavailable service remains ambiguous and preserves the pending request.

If cash was physically collected but issuance is rejected, the agent must agree the correction with the customer or return the cash. Do not mark a second sale paid or create arbitrary access to conceal the failed issuance. Expired pairings can be replaced by a fresh customer-generated code after the saved request's outcome is resolved.

Card payment links share the same stock. A unit reserved by a link whose customer never finished paying returns to the agent automatically. About one hour after the link and its quote expire, PasoFi cancels the unpaid card payment at Stripe and releases the unit (see `STRIPE_PAYMENTS.md`). A customer still completing card authentication keeps the reservation until that payment finishes or fails. Do not sell the same unit for cash while a card link still shows **payment pending**.

## Automatic usage display

The visible customer usage view reads the authenticated `/v1/usage` snapshot every five seconds. It refreshes on focus/reconnection and after relevant mutations, pauses in inactive views and backs off after errors or rate limits. It retains the last confirmed balance with an explicit delayed/offline label; a failed request does not display a fabricated zero.

The service reads one consistent database snapshot with a two-second query limit. Totals cover every eligible entitlement, independent of history pagination. Byte totals remain exact decimal strings through the API and use integer arithmetic for the balance. Active and queued allowance are shown separately, alongside the current connection or account-review state.

The UI distinguishes **when it checked the ledger** from **when a router report was received**. Current RADIUS configuration requests accounting updates every 60 seconds. A five-second screen refresh cannot invent usage that has not arrived from the router. No animated countdown or optimistic byte deduction is used to imply otherwise.

Connection reservations are shown separately and are not deducted from the remaining balance a second time. A reservation may still require review after its bundle has expired or been reversed, so it can exceed the currently usable allowance. A held or uncertain connection does not instruct the customer to buy another bundle to clear the review.

History and usage responses are bound to the resolved customer. Owner/generation guards discard late responses after logout or an account switch. An older history response cannot overwrite newer usage counters, and stale connection responses cannot restore private credentials after freshness is lost.

## Test evidence and limits

The isolated acceptance journey uses actual administrator and agent registration, authenticators, approval, site allocation, a customer session, cash sale, private pairing and redemption. Unique synthetic staff addresses use a reserved `.test` domain. These are disposable application accounts, not real personal inboxes or merchant registrations; the current staff flow does not send a verification email.

The guarded accounting fixture then calls the real grant/accounting functions for that test's sole redeemed entitlement with cumulative 1,000,000 upload and 2,000,000 download bytes. The browser must observe the changed used/remaining balance automatically, without clicking refresh. Repeating the same cumulative report does not debit twice. Cleanup is restricted to that test's owned identities, site, sale and labeled network grant.

See [TESTING.md](TESTING.md) and [BUILD_STATUS.md](BUILD_STATUS.md) for completed exact-revision test records. Browser fixtures prove application behavior. They do not replace physical router enforcement, real staff enrollment, native cookie acceptance or off-host operational qualification.
