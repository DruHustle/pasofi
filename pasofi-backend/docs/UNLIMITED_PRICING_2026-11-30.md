# Fixed and Unlimited bundle pricing — 30 November 2026

## Assigned retail prices

The owner requested realistic Zimbabwe pricing and a useful distinction from
PasoFi's existing limited data offers. Currency is **USD**. The six new versions
are seeded **unpublished**; assigning a price does not activate sales.

| Unlimited offer | Continuous validity after activation | Price | New version |
| --- | --- | ---: | --- |
| 30 minutes | 1,800 seconds | $0.50 | `unlimited-30m-v1` |
| 1 hour | 3,600 seconds | $0.75 | `unlimited-1h-v1` |
| 5 hours | 18,000 seconds | $1.50 | `unlimited-5h-v1` |
| Day | 24 hours | $2.00 | `unlimited-day-v1` |
| Week | 7 days | $6.00 | `unlimited-week-v1` |
| Month | 30 days | $15.00 | `unlimited-month-v1` |

Payment/redemption does not start the clock. The existing activation queue remains:
active usable bundles precede queued purchases. Once activated, a timed bundle's
clock continues while disconnected; reconnection never resets its expiry. There
is no byte quota for an explicit time-only allowance. Unlimited data does not
promise unlimited speed or concurrent devices.

## Comparison with the published Fixed catalogue

A public production catalogue read on 30 November confirmed these prices and
validities. The new work does not replace these versions or change their prices.

| Fixed offer | Data | Validity | USD |
| --- | ---: | --- | ---: |
| Mini | 2 GB | 3 days | $0.50 |
| Flex | 5 GB | 7 days | $1.00 |
| Week | 20 GB | 7 days | $3.00 |
| Fortnight | 35 GB | 14 days | $5.00 |
| Three Week | 60 GB | 21 days | $8.00 |
| Month | 75 GB | 30 days | $10.00 |

The commercial distinction is lighter use over a longer window versus heavier
use within a shorter, continuous time window:

- The 1-hour price was reduced from the initial $1 proposal to **$0.75**. At $1,
  it would compete with 5 GB valid for seven days without a sufficiently clear
  benefit for many buyers. The $0.75 ticket is lower, while the fixed offer keeps
  its much longer validity.
- The 30-minute offer retains the current $0.50 minimum ticket. It is intended for
  a brief heavy-use visit. Mini gives light users three days at the same price.
  Do not promise that every connection can transfer more than 2 GB in 30 minutes.
- Five hours at $1.50 and a day at $2 sit between the $1 Flex and $3 Week tickets.
- Weekly Unlimited is twice the $3 price of 20 GB over the same seven days.
  Monthly Unlimited adds $5 to the $10 price of 75 GB over the same 30 days.
- No new Unlimited offer provides at least the validity of a Fixed offer at an
  equal or lower price. Fixed remains a useful lower-cost choice.
- Longer Unlimited periods always cost more in total and less per hour. One
  week costs less than seven daily passes; one month costs less than four weekly
  passes. These are comparisons of retail time windows, not promises of usage.

The software's existing RADIUS rate setting is not evidence of an achieved speed
at either physical site. No Mbps promise has been added to the catalogue.

## Zimbabwe market checks

Sources were checked on **30 November 2026**. Where the provider does not state an
effective tariff date, this is an observation date, not proof of when the price
was introduced. These offers differ in mobility, device count, speed, validity,
location restrictions and fair-use terms; they are benchmarks, not identical
products.

| Provider and primary page | Observed comparison | Relevance and qualification |
| --- | --- | --- |
| [NetOne USD bundles](https://www.netone.co.zw/usd-bundles) | US$1 for 1,200 MB/1 hour; US$4 for 1 GB/7 days; US$7 for 5 GB/30 days; US$12 for 10 GB/30 days | Explicit USD mobile data; useful short-duration and budget benchmarks |
| [Econet USD data bundles](https://www.econet.co.zw/usd-data-bundles/) | US$1 for 1,200 MB/1 hour and US$2 for 3,000 MB/1 hour | Explicit USD hourly mobile data, with a finite quota |
| [NetOne promotions](https://www.netone.co.zw/promotions) | NoCap Weekend US$5 for Saturday/Sunday; fair-use reduction to 200 kbps | A calendar weekend promotion, not an unrestricted rolling weekly plan |
| [KonnektAI hotspot plans](https://www.konnektai.co.zw/hotspot-plans) | $1/5 GB/24 hours; $3/20 GB/7 days; $5/30 GB/14 days; $10 Unlimited/30 days for 5 devices; $15 Unlimited/30 days for 10 devices | Closest published hotspot comparison. The page uses `$` without explicitly identifying USD; do not present currency equivalence as verified |
| [NetOne OneFi](https://www.netone.co.zw/onefi) | US$60/30 days with 500 GB fair-use terms | Fixed-location home/SME service; a secondary comparison only |

KonnektAI demonstrates that a low monthly hotspot price exists in the market,
subject to its own currency and service terms. PasoFi's $15 monthly price is a
chosen retail starting point, not a claim to be the cheapest hotspot or to match
another operator's speed/device allowances. Conflicting or stale pages, including
older TelOne hotspot PDFs, were not used to set a current tariff.

## Commercial and release limits

The prices are assigned at the owner's request. Profitability has not been
verified: actual per-site upstream costs, permitted commercial usage, attainable
capacity, payment fees, commission, taxes and customer utilization are still
needed. Revisit pricing using those observed costs and usage before broadening
sales; never rewrite an already sold bundle's terms.

The UI groups both categories under **Find your fit**, with equal-width tabs and
matching cards. Planned Unlimited cards show their prices and **Coming soon**.
Only a published product returned by the v2 service contract can enter checkout.
A server-provided price/duration replaces its planned display; the client does
not invent a purchasable product from this document.

Publication and new sales require the separately qualified v2 contract rollout,
explicit time-only sales enablement and a nonempty set of qualified physical sites.
The contract advertisement defaults to v1 until that rollout is complete.
Network credentials and grants also
check their exact site independently. Historical purchases, refunds, invoices,
verified payment fulfillment and network settlement remain recoverable when new
sales are paused. See [implementation and activation record](UNLIMITED_TIMED_BUNDLES.md).
