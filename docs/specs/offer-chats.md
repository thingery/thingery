# The chat about an item

Status: approved design, second version: a chat can start with a message, not only with an offer. Extends `price-offers.md` and `order-messaging.md`.

## Problem

An offer used to live on the item page and in a list of offers, away from any conversation. A
buyer could not explain an offer, a seller could not answer in words, and the two could only write
to each other once an order existed.

## Behavior

- One chat per item and buyer. The buyer starts it, with an offer or with a message about an item on
  sale. A seller can only answer, so nobody is written to about something they did not list or ask
  about. An offer made later joins the same chat.
- A chat is created by its first message, so there are no empty ones.
- Offers, counteroffers and their answers are part of the chat, in time order with the messages.
- Both parties can write while the item is on sale and the pair has no order. A declined or expired
  offer does not close the chat.
- The seller can offer a price whenever no offer waits for an answer: after one was declined,
  withdrawn or expired, or to a buyer who only asked something. It is a new offer the buyer accepts,
  declines or answers with another price. It cannot be above the listed price, and it counts toward
  the same limits (5 offers per buyer and item, 10 a day per account). The listed price stays.
- When the pair gets an order, its message thread takes over: sends to the chat are refused, and the
  order shows the chat as the earlier part of the conversation. If the order falls through unpaid
  and the buyer makes a new offer, the chat opens again.
- The other party gets a notification and an email when they are written to, once per run of
  messages: opening the chat or answering ends the run. Neither carries the message. Opening the
  chat marks its notifications read. The email waits 5 minutes and is not sent if the chat is
  opened first, so a live conversation sends none. It follows the account's order-email preference.
- Phone numbers, emails, links and handles are covered with `•••` in every payload until there is an
  order, for the sender too. The stored text is what was written.
- Unread counts what the other party did since the viewer last opened the chat: messages, offers and
  answers. The read position is private to each party.

## Data

- `offer_messages`: text rows keyed by `(item_id, buyer_id)`. The sender's role is derived on the
  server.
- `offer_chat_reads`: one read position per party and chat.
- `offer_buyer_quota.chats`: chats the buyer started with a message that day.
- `item_offers` stays the source of truth for offers. A seller's own offer starts a new chain, so
  its `parent_offer_id` is null.

## API

A chat is addressed by the id of any of its offers or messages. The first one's id is the canonical
one. `latest_offer` is null in a chat without offers.

| Route | Auth | Answer |
|---|---|---|
| `GET /api/offer-chats` | cookie or session bearer | the viewer's latest 100 chats. `item_id` keeps only those about one item |
| `POST /api/offer-chats` | session bearer only | `item_id` and `body`: starts the chat, or joins the buyer's existing one. Answers `chat_id` and the message |
| `GET /api/offer-chats/:id` | cookie or session bearer | one chat, its offers and messages. `mark_read=false` leaves the read position alone |
| `GET /api/orders/:id/offer-chat` | cookie or session bearer | the part before that order |
| `POST /api/offer-chats/:id/messages` | session bearer only | the message sent |
| `POST /api/offer-chats/:id/offers` | session bearer only | `amount_cents`: the seller's offer. 422 `offer_limit_open` while another waits for an answer |

The MCP tools `my_chats`, `get_chat`, `send_chat_message` and `offer_to_buyer` use the same code, with
the same limits and masking. They need an account's key or token.

"Ask Thingery" reads and answers these chats too (`my_chats`, `get_chat`, `send_chat_message`). A
message waits until the user approves its exact text, shown as the other party will read it. The
approval sends it once, and only if nothing happened in the chat since the text was shown: a new
message, an offer or an answer voids it. What the other party writes can never send anything.

Offers work the same way there (`send_offer`, `answer_offer`): making one, answering with another
price, accepting, declining and withdrawing each wait on a card that states the price and what
follows. The card is checked again inside the offer's own transaction, under the chat's lock, so it
acts once. A buyer's card names the default saved address by label, city and country, and does nothing
if that address changed. A seller is told only that the buyer has no address, never where they live.

A missing chat, a malformed id and another party's chat are the same 404. A closed chat answers 409.

## Limits

- 1 to 2000 characters per message, 30 messages per person per chat.
- 10 new chats started with a message per buyer per day.
- 20 messages per account per hour, shared with order messages.

## Known limits

- A contact written in words, or split across several messages, is not covered.
- After a cancelled order, a chat that began before it opens again only with a new offer.
- The tools cannot read the chat that came before an order by the order's id
  (`GET /api/orders/:id/offer-chat`). `my_chats` still lists it, with its `order_id`.
