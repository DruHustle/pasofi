# Direct payment preparation

EcoCash sources were rechecked on 2026-11-17. Direct mobile money is pending. Cash sales and the separately gated [Stripe checkout](../../../STRIPE_PAYMENTS.md) have their own fulfillment paths.

## Bank and Zimswitch selection

The [payment investigation](../../docs/PAYMENT_INTEGRATION_RESEARCH_2026-11-02.md) now compares Stanbic, CBZ/iVeri, CABS and ZB/Smile&Pay, with current-source dates and pricing limitations. Stanbic is the first commercial candidate for online Visa/Mastercard, CBZ provides a strong documented integration alternative, CABS must confirm its online acquiring offer, and ZB is a candidate for combined cards and wallets. No bank has been selected or merchant account approved by this work.

Zimswitch is a payment network and online-gateway route onboarded through an acquiring bank. CABS card issuing and physical POS support do not prove online merchant Visa/Mastercard acceptance. Pasofi requires the actual merchant contract, enabled card brands/currencies, settlement arrangement, sandbox and authenticated verification/refund specification before implementing that bank's adapter. Published customer/account charges are not merchant commission, and no tariff is an application constant.

`paymentConfiguration` supports the explicitly qualified Stripe checkout path independently from an explicit demo-only mock payment. The mock path requires `PAMOFI_PAYMENTS_ENABLED=true`, `PAMOFI_PAYMENT_MODE=mock` and demo/development environment checks; `PAMOFI_PAYMENT_PROVIDER` may be unset for legacy demos or exactly `mock`. Selecting `stripe` delegates to the separately qualified Stripe configuration and its live network/RADIUS/router safety gates. Any other explicit value (including `ecocash`, `innbucks`, unsupported banks, an empty string or a typo) disables checkout; it must never fall back to mock. Setting a mock selector in production does not authorize payments.

The gate regression checks cover Pesepay, EcoCash, InnBucks, Stanbic, CBZ, ZB, CABS and Zimswitch across unsupported sandbox/production modes and attempted mock fallback. They assert disabled public capabilities, unavailable checkout/callback routes, and no outbound HTTP calls. These are local boundary tests; they do not certify a bank integration or enable a digital payment method.

> **Update 2026-12-26:** a third, manual path is built and switched off: Send Money to the PasoFi wallet, checked by staff. See [ECOCASH_MANUAL.md](ECOCASH_MANUAL.md).

## Two independent EcoCash customer journeys

PasoFi supports the product design for **both** journeys and must enable them independently.

| Customer journey | Start | Provider data needed | Fulfillment | Launch state |
| --- | --- | --- | --- | --- |
| EcoCash checkout inside PasoFi | Customer selects site and bundle in Web, iOS or Android; provides own EcoCash number and approves a merchant-initiated charge | Official Online Payments initiation, immutable correlation, read-only status, independently proven amount/currency/destination merchant, authentication and reversal contract | Fulfill the paid order once after verified settlement; expose an existing redeemable voucher or queued entitlement as appropriate | Checkout adapter built and switched off (`PAMOFI_ECOCASH_CHECKOUT_ENABLED`); **not enabled** in any environment. See [ECOCASH_ACTIVATION.md](ECOCASH_ACTIVATION.md) |
| EcoCash Pay Merchant, app or USSD | Customer independently pays the **published exact price** to a registered PasoFi merchant code, without starting PasoFi checkout | Authoritative incoming merchant credit feed or authenticated webhook, receiving merchant ID, original transaction ID, amount, currency, payer's SMS-capable number, settlement and reversals | One credit -> one voucher -> SMS to the payer -> optional redemption by purchaser or recipient | Local synthetic-credit path only; **not enabled** for production |

**No double billing or invented funds:** These are distinct funding sources. An unsolicited Pay Merchant receipt never completes an unrelated checkout order. A checkout callback never manufactures a Pay Merchant credit. Use provider transaction identities and immutable ledger records for both; persist before side effects. Customer-visible success requires separately verified payment and any physical network authorization. A received payment must not be deemed settled solely from an SMS or customer-entered reference.

**UX contract:** Show both choices on the bundle purchase screen, but label each one pending unless that *specific* provider path is qualified. Do not display a payable merchant number, enable a send-money button, collect customer wallet PINs, or issue a production voucher from simulation. Card/Stripe and agent cash methods remain independent options. Keep the advertised bundle price, allowance and duration consistent across both EcoCash journeys and all participating PasoFi sites. Let customers check recorded status and contact support if a paid credit cannot be matched.

**Launch gates, per journey:** approved merchant agreement, supported USD (or explicitly approved currency) price catalogue, qualified provider response authenticity and reconciliation, successful and declined transactions, duplicate/out-of-order callbacks, reversal/refund and lost-notification recovery, live SMS delivery, voucher use across sites, network authorization/accounting and supervised operator acceptance. Only unlock the corresponding backend capability after all its gates pass. The two paths must not share an activation flag.

## Incoming EcoCash transfers for Wi-Fi vouchers

A customer should be able to pay the PasoFi merchant from their EcoCash app or USSD menu and receive a voucher by SMS without first opening PasoFi. For this flow, choose one exact USD price for each offer advertised on the merchant account. A customer sending for somebody else receives the code on the paying phone and can pass it on. The code can be redeemed once.

### What EcoCash needs to provide

EcoCash describes handset confirmations for ordinary Send Money. The recipient's documented confirmation includes the amount, sender name and approval code. The merchant channel separately describes a confirmation with the paying number. As of 2026-11-17 the public API catalogue lists BillPay (EPG Push) as coming soon. A merchant SMS by itself does not establish a server integration. [Send Money](https://ecocash.co.zw/ecocash-send-money/) · [Merchant terms, section 3.4](https://partnerapplications.ecocash.co.zw/terms-and-conditions) · [API catalogue](https://developers.ecocash.co.zw/)

When applying for the merchant code, ask EcoCash specifically for incoming **customer-initiated** payments from USSD and the app. Request authenticated notifications or an authoritative merchant transaction feed, the reconciliation and reversal procedures, and test credentials. Ask for examples identifying the destination merchant, original transaction ID, payer's SMS-capable number, settled amount, currency, status and original payment time. Obtain their retry, authentication and replay contract and confirm how to recover missed events. [Merchant application](https://ecocash.co.zw/merchants/) · [Contact EcoCash](https://ecocash.co.zw/contact-us/)

The documented Online Payments charge below offers a separate journey. A PasoFi checkout would select the bundle, request a charge, and the customer would approve on their phone. Its lookup takes the customer number and the correlator generated for that charge. It cannot enumerate transfers made independently to the merchant. [Online Payments](https://developers.ecocash.co.zw/docs/online-payments)

### Implemented behavior

The prepaid service records each simulated incoming credit under the receiving merchant and original transaction ID. It checks the price and currency against an explicitly configured offer active at the payment time, verifies that the published bundle still matches its quoted allowance and validity, and uses the payer number on the credit for delivery. The credit, encrypted voucher and delivery event commit together. Notification resolves the phone and voucher privately from prepaid and sends through the mock SMS worker. The existing voucher redemption screen accepts the code in demo. One successful redemption creates one entitlement.

| Observation | Outcome |
| --- | --- |
| Same credit delivered twice, including concurrently | One voucher and one initial delivery job |
| Amount has no matching offer, or two bundles match | Credit retained for review, with the reason |
| Missing payer number, unsupported currency, changed catalogue terms or expired start window | Credit retained for review |
| Payment addressed to another merchant | Ignored by this merchant configuration |
| Same reference with conflicting payment details | Original details preserved, voucher held and any redeemed access fenced |
| Reversal before the credit, before redemption or after redemption | Original reference remains closed. An unused code stops working. A redeemed entitlement is revoked. Evidence of use is flagged for review. |

### Run the simulated journey

Run the existing five-database integration gate from the repository root, following the disposable setup in [Testing PasoFi](../../docs/TESTING.md). It exercises a synthetic transfer, a repeated notification, private SMS resolution, delivery to the mock SMS sink, a customer session, repeat redemption and the account's resulting allowance.

```sh
node pasofi-backend/local-tools/verify.mjs --integration --browser
```

The input fixture at `test/fixtures/ecocash-credit.mjs` reads `config` and `observation` from standard input. It requires demo/development, a disposable loopback prepaid database, an isolation acknowledgement and demo delivery keys. It enables `PAMOFI_ECOCASH_MERCHANT_CREDITS_ENABLED` for that process and exercises the merchant intake with a locally generated signature. The existing transaction handles duplicate original references, review records, vouchers and delivery events after the verifier authenticates the raw envelope and its signed delivery time.

The switch defaults to off. The intake currently accepts only the disposable demo ledger even when enabled. The synthetic envelope and key live in the tests. Production integration needs EcoCash's endpoint, signature or feed authentication and replay specification, test credentials, and authoritative examples for original credits and reversals.

Production activation requires an adapter for the contract EcoCash supplies, provider-certified samples including reversals, a qualified SMS sender and a supervised payment through voucher redemption and hotspot access. The simulation cannot send real SMS or grant a router session. No production receiving number or merchant credentials are configured by this feature.

## Official EcoCash contract reviewed

The [Online Payments documentation](https://developers.ecocash.co.zw/docs/online-payments) describes merchant collections using HTTP Basic authentication and these sandbox endpoints:

| Operation | Endpoint |
| --- | --- |
| Initiation | `POST https://developers.ecocash.co.zw/sandbox/payment/v1/transactions/amount/` |
| Lookup | `GET https://developers.ecocash.co.zw/sandbox/payment/v1/{endUserId}/transactions/amount/{clientCorrelator}` |

Online Payments is distinct from the EPG `serviceRequest` family. Its request carries merchant configuration, a customer number, monetary terms and merchant-generated correlation references. The documented successful lookup echoes those references and the customer, with `ecocashReference`, `transactionOperationStatus:Charged` and `responseCode:00`. Its example does not return paid amount, currency or merchant identity. `notifyUrl` is optional.

The [general Errors page](https://developers.ecocash.co.zw/docs/errors) lists EPG errors. Those codes do not establish an Online Payments terminal-failure or reversal mapping. A not-found response is not treated as permission to charge again.

The [Go Live page](https://developers.ecocash.co.zw/docs/go-live) requires merchant registration and review of testing before production credentials/endpoints are issued. None have been requested or supplied for this work.

## Implemented boundary

**Update 2026-11-23:** the checkout journey is now wired, switched off, through `src/ecocash-checkout.ts`. It uses the generalized client in `src/ecocash.ts` and fulfils only when the lookup's provider-reported amount, currency and merchant code match the order. Activation steps and the remaining provider questions are in [ECOCASH_ACTIVATION.md](ECOCASH_ACTIVATION.md). The paragraphs below describe the original standalone sandbox class, `EcoCashSandboxAdapter`, which is unchanged.

`src/ecocash.ts` is a standalone sandbox preparation adapter. It has no import from the application checkout registration and does not implement the settlement `PaymentAdapter` interface. Its only network destinations are the fixed official sandbox paths above. Configuration is explicit constructor input; no environment variable activates it.

`prepareEcoCashPayment` creates immutable request context from server order terms and a unique attempt UUID. The same UUID becomes the correlation and reference values. The caller must persist the complete context before any initiation; automatic retry of the POST is prohibited. A timeout preserves the original lookup identity. The implementation itself performs no automatic POST retry and exposes a separate read-only lookup method.

Initiation always returns `lookup_required`, including transport errors and reported success. Lookup verifies the echoed correlation, reference and customer, checks the provider reference shape and requires the documented status/code combination. A matching result returns `review_required` with `settlement_terms_unverified`. It never infers monetary proof from the request or accepts unqualified extra response fields as a new settlement contract. It cannot create an entitlement or mark a charge verified.

Responses are bounded to 64 KiB; requests have finite timeouts and disallow redirects. Callback URLs are omitted because the reviewed public pages do not specify an authenticated callback and replay-protection contract. Customer PINs are never requested. The merchant sandbox PIN belongs only in private adapter configuration. Credentials use JavaScript private fields and are not returned with observations.

The standalone adapter can also prepare a sandbox-only `REF` or `REV` request against the documented refund endpoint, using a fresh adjustment identifier and an original EcoCash reference. The request amount is capped at the original request amount. A documented, matching `Refunded` response still returns `review_required`; a reversal response or ambiguous result stays `unknown`. The module does not track cumulative refunds, retry a POST, change the ledger, or enable a provider. The future caller must persist adjustment context, prove the original settlement and enforce cumulative refund limits before any provider call. These sandbox helpers are not a production refund system.

Contract tests use fake HTTP responses only. They cover the documented request/authentication, loss of the initiation response, repeated lookup without another POST, reference/customer mismatch, status/code mismatch, oversized/malformed/error replies, rejection of production configuration and the absence of automatic fulfillment.

## Inputs needed before a real integration can be enabled

1. Approved merchant credentials and terminal/merchant configuration, verified customer test numbers, and the provider-issued production endpoint contract.
2. An authoritative settlement response or merchant reconciliation contract that independently proves the paid amount, currency and destination merchant, tied to the immutable correlation identity. Request values alone do not supply that evidence.
3. Documented terminal-failure, pending, reversal/refund and duplicate-request behavior, including accepted correlation length/format. The prepared UUID format requires provider acceptance testing.
4. Controlled sandbox evidence for success, declined/insufficient funds, timeout, ambiguous response, duplicate request, missing lookup and reversal scenarios. If callbacks are introduced, their authentication, canonicalization and replay rules must also be qualified.

The direct-provider ledger identity (`ecocash`/`ecocash_test`), the encrypted customer/correlation context committed before the first POST, the provider-specific reconciliation and the customer approval UI now exist. They stay closed behind their own switch and gates, so a single configuration change can't start charges. See [ECOCASH_ACTIVATION.md](ECOCASH_ACTIVATION.md).

## Historical provider compatibility

Migration `026_provider_identity.sql` retains `pesepay` for historical rows and adds a truthful `mock` identity. It relabels an older simulator record only when its provider reference and order both match a local mock record. All other historical records remain unchanged. The current worker filters its claims by provider, and reconciliation verifies adapter identity before an external check and again under the transaction lock.

Historical status remains readable by its owner even with checkout disabled. It describes the existing ledger, without contacting Pesepay or silently completing unresolved old transactions. The removed provider has no callback, sandbox registration, configuration selector or active reconciliation worker in the application.
