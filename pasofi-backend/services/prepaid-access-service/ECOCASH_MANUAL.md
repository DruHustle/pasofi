# EcoCash Send Money, checked by staff

**State:** built and tested with made-up payments, **switched off**. No environment runs it. Switch it on only when the wallet exists and the steps below are done.

This is the simplest way to take EcoCash before a merchant API is available. It is separate from the automatic [EcoCash checkout](ECOCASH_ACTIVATION.md), from [merchant payments that send a voucher](DIRECT_PAYMENTS.md) and from cash sales.

## How it works

1. The customer picks a bundle and **EcoCash**. PasoFi shows the exact amount, our EcoCash number and the name it is registered under.
2. The customer sends the money with `*151#` or the EcoCash app and checks that EcoCash shows the same name before entering their PIN.
3. EcoCash sends an SMS with an **approval code** to both the customer and our wallet phone. The customer types that code in PasoFi. If they paste the whole message, only the code leaves their phone.
4. An admin opens **Administration → EcoCash payments**; support sees **EcoCash to check** right after signing in. They look for the same code **in our wallet's own history**, choose **Found it** and type the amount they see there.
5. **Confirm payment** adds the bundle and issues the receipt. The customer's page updates by itself. A customer who closed the page finds the payment again under **Paid with EcoCash?** in their account.

The customer's message or screenshot is never proof. Messages can be edited; our wallet's history cannot.

## Rules the service and database enforce

- One approval code pays for one bundle. `O`/`0` and `I`/`L`/`1` count as the same character, so a look-alike is not a second code.
- Less money than the price is refused. More is accepted and the real amount is recorded.
- Only **admin** and **support** can check payments. Selling agents cannot see the list.
- Every decision is recorded with the person, time, code and amount. The price, order and wallet shown to the customer can never be changed.
- A decision applies only to the code the checker was looking at. If the customer corrects the code meanwhile, the checker must look again.
- A customer has five tries per payment and at most three payments waiting.
- A payment without a code closes after 7 days. A payment with a code waits until somebody checks it.
- Payments are recorded as `ecocash_manual`, never as cash. The agent's cash shift is not affected.

## Settings

New payments open only when **every** row holds.

| Setting | Value |
|---|---|
| `PAMOFI_ECOCASH_MANUAL_ENABLED` | `true`. Defaults to `false`. |
| `PAMOFI_ECOCASH_MANUAL_NUMBER` | The EcoCash number, for example `077xxxxxxx`. Customers see it. |
| `PAMOFI_ECOCASH_MANUAL_NAME` | The name EcoCash shows for that number, letter for letter. |
| `PAMOFI_ECOCASH_MANUAL_HOURS` | Daily checking hours in Zimbabwe, for example `07:00-21:00`. Customers see them. |
| `PAMOFI_ECOCASH_MANUAL_SITE_IDS_JSON` | JSON array of location IDs. Add `0a11e000-0000-4000-8000-000000000001` (Online) for customers buying away from a hotspot. |
| `PAMOFI_PAYMENTS_ENABLED`, `PAMOFI_PAYMENT_MODE` | `true` and `production`. |
| `PAMOFI_CUSTOMER_NETWORK_ENABLED`, `PAMOFI_RADIUS_QUALIFIED`, `PAMOFI_ROUTER_CONTROL_QUALIFIED` | All `true`, as for card payments. |

Deploy with `infra/production/ecocash-manual.compose.yaml` on top of the files already in use. It needs no password, no key and no outside connection. Migration `053_ecocash_manual_payments.sql` and the grants in `role-policies.json` are applied by the normal release.

## Before switching on

1. Register the wallet to the business. EcoCash Plus is meant for small businesses; ask EcoCash for its daily and monthly limits, USD support and the cost of moving money to the bank.
2. Send a small amount from another phone and write down the **exact name** EcoCash shows.
3. Decide who checks payments and during which hours. Give each person their own PasoFi support account with a second step. Keep the wallet PIN off the checkers' notes and out of PasoFi.
4. Set the settings above, first with a single location.
5. Add EcoCash refunds to the service terms: money goes back by EcoCash to the number that paid.
6. Make one real $1 purchase: pay, enter the code, confirm it, connect with the bundle and open the receipt.
7. Make one deliberate mistake: enter a wrong code, answer **Not found**, then correct it.
8. Return the $1 in EcoCash, then reverse the test payment as an admin.

The website offers EcoCash as soon as the settings are on. The phone apps offer it from the first build that contains this feature; older apps keep working and simply do not show it.

## Every day

- Check waiting payments during the published hours. Our wallet phone gets an SMS for every payment.
- At the end of the day compare **Daily totals** under **Checked** with the wallet history for the same day. Money in the wallet without a PasoFi payment means a customer has not sent a code. Search for the code when they contact support.
- Move money to the bank before the wallet reaches its limit; EcoCash refuses payments above it.

## When something is wrong

| Situation | What to do |
|---|---|
| The code is not in the wallet history | **Not found**, then "No payment with this code". The customer is asked to check the code. |
| Too little arrived | **Not found**, then "The amount is less than the price". The customer is asked to contact us. Return the money in EcoCash, or wait until the rest arrives, open **Checked**, choose **Found it after all** and type the total. |
| The code was already used | **Not found**, then "The code already paid for another bundle". The customer is asked to check the code. |
| The wrong payment was confirmed | An admin opens **Checked** and chooses **Reverse**, then "It was confirmed by mistake; no money came in". The code can then be used by its real owner. |
| The customer gets their money back | Send it back in EcoCash first, then an admin chooses **Reverse**, then "I have already sent the money back with EcoCash". The bundle is withdrawn and the code stays used. |

PasoFi never sends or returns EcoCash money itself.

## Pausing and switching off

Set `PAMOFI_ECOCASH_MANUAL_ENABLED=false` and **keep the overlay**. The option disappears for new purchases, the number is no longer shown, and staff can still check payments already sent. Remove the overlay only when nothing is waiting.
