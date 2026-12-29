# The chat an offer opens

Status: approved design, first version. Extends `price-offers.md` and `order-messaging.md`.

## Problem

An offer used to live on the item page and in a list of offers, away from any conversation. A
buyer could not explain an offer, a seller could not answer in words, and the two could only write
to each other once an order existed.

## Behavior

- One chat per item and buyer. It exists once that buyer has made an offer on the item, so a chat
  never starts with a loose message.
- Offers, counteroffers and their answers are part of the chat, in time order with the messages.
- Both parties can write while the item is on sale and the pair has no order. A declined or expired
  offer does not close the chat.
- When the pair gets an order, its message thread takes over: sends to the chat are refused, and the
  order shows the chat as the earlier part of the conversation. If the order falls through unpaid
  and the buyer makes a new offer, the chat opens again.
- Phone numbers, emails, links and handles are covered with `•••` in every payload until there is an
  order, for the sender too. The stored text is what was written.
- Unread counts what the other party did since the viewer last opened the chat: messages, offers and
  answers. The read position is private to each party.

## Data

- `offer_messages`: text rows keyed by `(item_id, buyer_id)`. The sender's role is derived on the
  server.
- `offer_chat_reads`: one read position per party and chat.
- `item_offers` stays the source of truth for offers. No offer rule changes.

## API

A chat is addressed by the id of any of its offers. The first offer's id is the canonical one.

| Route | Auth | Answer |
|---|---|---|
| `GET /api/offer-chats` | cookie or session bearer | the viewer's latest 100 chats |
| `GET /api/offer-chats/:id` | cookie or session bearer | one chat, its offers and messages. `mark_read=false` leaves the read position alone |
| `GET /api/orders/:id/offer-chat` | cookie or session bearer | the part before that order |
| `POST /api/offer-chats/:id/messages` | session bearer only | the message sent |

A missing chat, a malformed id and another party's chat are the same 404. A closed chat answers 409.

## Limits

- 1 to 2000 characters per message, 30 messages per person per chat.
- 20 messages per account per hour, shared with order messages.

## Known limits

- A contact written in words, or split across several messages, is not covered.
- Messages send no email or notification. Offers and their answers still do.
- The MCP tools do not carry these messages yet. Offers made by tools do appear in the chat.
