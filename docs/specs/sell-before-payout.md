# Selling before payout setup

Status: approved design, off by default (`SELL_BEFORE_PAYOUT`).

## Problem

On a card-only deployment nobody can buy from a seller until that seller has given their identity
and bank details. Most new listings cannot be bought, and the seller is asked for the most
sensitive data before there is any money to receive.

## Behavior

- To sell, a person only says which country they live in. A saved address answers it.
- The buyer pays by card as always: same price, same fee, same Buyer Protection. The platform holds
  the money.
- The seller can ship before giving their details.
- When the claim window ends and the seller cannot be paid yet, the money waits. It is sent once
  payout setup is complete, with no step from anyone.
- Until then a seller can make up to 3 sales and €150 in total. Cancelled and refunded sales do not
  count, except one returned to the buyer because the details never arrived: that one still counts. A listing that would pass the limit can be seen, but not bought.
- The money of a finished sale waits for the seller for 90 days from the payment. If the details are
  still missing on day 90, the buyer gets the money back and keeps the item. The item is not listed
  again.
- A seller whose payout account was rejected, or whose payouts were turned off after being on,
  cannot sell. An operator handles it.

- The seller hears what is missing when the item is sold, when it arrives, and when the money starts
  waiting. Reminders follow after 3, 7, 14 and 30 days: one for all the money, on the site and by
  email. From day 75 after the payment there is one every day, about the sale that runs out of time
  first, with the date the money goes back. They cannot be turned off, like other notices about money.
  A blocked seller gets none.

## Who can sell this way

All of these: a known country that the deployment allows, a verified email address, no rejected or
disabled payout account, no pending account takeover review, and a listing in euros.

## How it works

- `src/first-sales.ts` holds the rule. Every query that says whether an item can be bought and the
  creation of an order use the same SQL, so a page cannot promise what an order would refuse.
- Creating an order takes one lock per seller, so two buyers cannot both take the last allowed sale.
- `sellers.selling_country`: what the seller answered. The payout account is created with it.
- `sellers.payouts_blocked_at`: set when Stripe rejects the account or turns payouts off after they
  were on, cleared when they are on again.
- A finished sale stays in `payout_pending` without a transfer, and the existing sweep pays it. While
  it waits it is not a failed payout. It is reported to the operator after 45 days
  (`SELL_BEFORE_PAYOUT_ALERT_DAYS`), or at the usual time if the seller is blocked.
- On day 90 (`SELL_BEFORE_PAYOUT_REFUND_DAYS`) the sweep marks the sale, then refunds it. A marked sale
  is never paid out, so it cannot be both paid and refunded, even if the details arrive in between or
  the process stops halfway. A refund that fails is tried again and reported to the operator.
- The refund is not automatic when the seller's account was rejected or its details are being checked.
  The operator hears about that money from day 75 and decides.
- Turning the flag off stops new sales of this kind and the automatic refunds that have not started. Money already waiting is still paid once the
  seller finishes payout setup.

## API

- `GET /api/me` → `seller.payouts.first_sales`, only while it applies: `country`, `blocked`, `checking`,
  `sales`, `sales_left`, `cents_left`, `waiting_sales`, `waiting_cents`,
  `next_refund`: null, or in the last 15 days `{ on, amount_cents }` for the sale that goes back to the
  buyer first.
- `PUT /api/me/selling-country` `{ country }` → `{ country }`. Session and same origin only. 400 for
  an unknown or unsupported country, 409 once a payout account exists, 404 while the feature is off.

## Before turning it on

- The payment provider confirms how long the platform may hold money for a seller without a
  verified account. The alert must come well before that limit.
- The terms say when the money is sent and that it goes back to the buyer on day 90.
