# Several phones per bundle

A bundle says how many phones may be online with it at the same time. All of them use the same data and the
same days, at both sites together. The number is part of the terms, like price, data and validity.

| Bundle | Phones at once |
| --- | --- |
| `mini`, `unlimited-30m-v1`, `unlimited-1h-v1`, `unlimited-5h-v1`, `unlimited-day-v1` | 1 |
| `flex` | 2 |
| `week`, `unlimited-week-v1` | 3 |
| `fortnight` | 4 |
| `three-week-v1`, `month-80gb-v1`, `unlimited-month-v1` | 5 |

Migration `056` writes these numbers, also for bundles that are running, waiting or sold and not used yet.
Finished bundles and bench vouchers keep one. Afterwards an administrator can change a number: it counts for
new sales, and a bundle that is already sold keeps its number or gets the higher one, never a lower one.

## How it works

- **One ledger.** All connections of a bundle are charged to the same bundle under one lock per customer.
  Nobody can use more than what was bought, apart from what a router still lets through between two reports.
  When the data is used up, all phones are cut off, also when a review in Network reviews used up the rest.
- **A phone** is recognised by a keyed hash of customer and Wi-Fi address, which the network service sends. No
  address is stored here. Both keys, for the phone and for the browser window, are deleted 30 days after the
  connection ended.
- **A place** is taken until the router's final report agrees with the counters, or until the router has
  confirmed that the phone is gone. A phone that comes back takes its own place again.
- **No place left:** the router's page names the number and offers to move the bundle to this phone. The phone
  that came online last goes offline. With a bundle for one phone everything stays as it was.
- **Each browser window sees its own connection**, never another phone's name, address, site or data. It only
  learns how many phones are online. It can take the customer's other phones offline, all at once.
- **The history in an account** shows a window, for a bundle for several phones, only its own earlier connections.
  Those from before `learn` have no key and stay visible in every window of the account. Those from the time of
  `learn` become visible there again when their keys are deleted after 30 days.
- **A contradiction in the counters** holds up that one connection. It waits for a review, its place counts as
  taken, and the other phones stay online.

## The switch

`PASOFI_PHONES_PER_BUNDLE` belongs to `prepaid-access` only. Any other value stops the start.

| Value | Effect |
| --- | --- |
| `off`, or not set | One phone per customer, as before. The keys are neither stored nor used. |
| `learn` | Stores which phone and which window a connection belongs to. Customers see no difference, apart from one limit: the network service already counts requests for sign-in details by window, ten a minute each and fifty per customer instead of ten per customer. |
| `on` | As many phones as the bundle allows, the number in every answer, and the rules above. |

The administrators' bundle list and the voucher card batches show the number with every value, so that it can be
checked before `on`.

## Order of a release

It is one order together with the known phones and the free time: see [the
release](../local-tools/manual%20deployment/RELEASE_DEPLOY.md#one-order-for-the-release-of-january-2027). What this feature
needs there:

- **Before `learn`:** migration `056` here and `011` in the network service, then identity, the network service and
  `prepaid-access` of this version. The privacy text is live.
- **`learn` for at least 24 hours** with both RADIUS listeners of this version, so that every open connection knows its
  phone.
- **Before `on`:** the numbers in the administrators' bundle list agree with the table above, or are corrected there. At
  **both** sites the new router pages are in use and [known
  phones](../pasofi-routeros/portal/known-phones/README.md#the-switch-on-the-server) are `on`. Without that the router's page
  offers the move, but the tap does nothing. The health checks are updated. The posters are ready, and hang only
  after the trial with real phones.

Recreate `prepaid-access` after each change of the switch. It applies to all customers together.

### From `on` back to `learn` or `off`

Phones that are online stay online and are charged. They end after 24 hours at the latest. No further phone gets a
place next to another one. The first phone that asks when no other connection is open gets in, as before.

### Back to a release without this feature

The whole way back is [in the release](../local-tools/manual%20deployment/RELEASE_DEPLOY.md#way-back). For this feature: set
the switch to `off` first and wait until no customer has two open connections:

```sql
SELECT count(*) FROM (SELECT customer_id FROM access_grants WHERE state<>'closed' GROUP BY 1 HAVING count(*)>1) two;
```

Then the older images can come back, all at once. The schema stays.

If it cannot wait, both connections are still charged correctly and without a hold. But the older release does not end
the second one when the shared data is used up, so each may use up its own reservation, for 24 hours at most. So first
end all but the oldest connection of each customer and let clean-up finish:

```sql
UPDATE access_grants g SET disconnect_requested_at=now()
 WHERE g.state<>'closed' AND g.disconnect_requested_at IS NULL
   AND EXISTS (SELECT 1 FROM access_grants o WHERE o.customer_id=g.customer_id AND o.state<>'closed'
     AND (o.issued_at,o.id)<(g.issued_at,g.id));
```

## What to watch

- [The health check](../infra/operations/README.md) reports `account_holds` and `grants_contradictory` at once. A phone that is
  just leaving is no alarm; one that stays `uncertain` for 15 minutes is.
- Network reviews show how many other phones of the customer stay online. They are no obstacle to settling the one
  that waits. If the settled amount uses up the bundle, they go offline.
