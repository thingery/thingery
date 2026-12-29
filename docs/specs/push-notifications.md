# Push notifications

Status: approved design. Extends `offer-chats.md`.

## Problem

An answer in a chat or a new offer reached people by email or when they opened the site. A sale is
often decided in minutes.

## Behavior

- A person turns push notifications on for one device at a time: each phone or computer has its own
  switch. Signing out of a device turns it off there. Signing out every session mutes all of them.
- They cover messages, offers and orders. No promotions, payouts or account notices, and nothing
  about what the person just did themselves.
- A notification says who and which item, never what was written. A tap opens the chat or the order.
- A run of unread messages is one notification, as with the email (`offer-chats.md`). A newer
  notification about the same chat or order replaces the older one on the device.
- What was already read on the site is not sent. News older than 6 hours is not sent either.
- Emails do not change, and the email preference does not affect push notifications.
- Text is in the language the person used when they turned the device on: English or Italian.

## How it works

- `push_subscriptions`: one row per device. Turning on a device that belonged to another account
  moves it. An account keeps its 10 most recently confirmed devices.
- `push_outbox`: one row per notification and device still to be sent, written in the transaction
  that plans the notification. A sweep runs every 5 seconds. A failed send is tried 5 times over
  about 10 minutes. Rows are deleted once settled.
- The protocol (RFC 8030, 8291, 8292) is implemented on `node:crypto` in `src/notify/web-push.ts`.
  Its test reproduces the worked example of RFC 8291.
- Privacy and the limits on where the server posts: `docs/security.md` §4a-bis.

## API

- `GET /api/push` → `{ public_key }`: what a browser subscribes with, `null` while the feature is off.
- `POST /api/push/devices` `{ endpoint, p256dh, auth, locale }` → 201. Session only. Repeating it
  confirms the device. 400 for an unknown push service or unusable keys, 503 while the feature is off.
- `DELETE /api/push/devices` `{ endpoint }` → 200, whether or not the device was the caller's.

Both share a limit of 60 calls per hour and account.

## Turning it on

Set `WEB_PUSH_PRIVATE_KEY` in the deployment's `.env` (`node scripts/web-push-key.mjs` prints a new
one) and restart. The public key is derived from it. Keep the key: browsers tie each subscription to
it, so replacing it turns off every device. Unsetting it stops sending and hides the feature.
