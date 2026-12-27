# Seasonal promotions

Once Supabase is configured, manage campaign dates, copy, visibility, and promotional room rates in the [staff portal](admin/README.md). The schedule below describes the static fallback used before the management API is connected.

The booking windows are defined once in `js/promotions.js`, using Philippine time (`+08:00`):

| Campaign | First day shown | Last day shown |
| --- | --- | --- |
| Habagat | July 1, 2026 | November 30, 2026 |
| Christmas celebrations | November 1, 2026 | December 31, 2026 |

`startsAt` is inclusive. `endsAt` is exclusive, so an offer ending November 30 uses December 1 at midnight. Years are explicit: an old promotion will not return automatically the following year.

Cards and room badges with `data-promotion="habagat"` or `data-promotion="christmas"` are shown only during their campaign's window. New seasonal cards and badges should have `hidden` in their HTML; the script reveals them when active.

The `data-nightly-rate` amounts in the room cards in `index.html` set the regular nightly rates. Room `promoPrice` values and `promotionId` associations live in `js/main.js`. During an active room campaign, the card and room details show the offer price, then return to the regular rate when it ends. The room cards show regular rates even when JavaScript is unavailable.

One active offer is centered. With no active offers, the promotions section shows a general availability link. Open tabs refresh at campaign boundaries and when visitors return to the page. Scheduling uses the visitor's device clock.

To renew an offer, review its dates, prices, and terms, then update the schedule and corresponding visible date labels. Keep `js/promotions.js` before `js/main.js` in `index.html`, and change the scripts' `?v=` values when updating them so cached copies are refreshed.

Run the scheduling and page-state checks with:

```sh
node --test tests/promotions.test.cjs
```
