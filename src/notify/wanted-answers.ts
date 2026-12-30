// Tells a buyer that a listing answers their wanted post. Called when the
// answer becomes public, so the listing it leads to can be opened.

import { pool } from "../db.js";
import { planAccountNotification } from "./items.js";
import { renderBuyerWantedAnswered } from "./templates.js";

/** Plans one notice per answer this listing gives to a post that is still
 *  open. Replay-safe: an answer is told once. Never throws, because the
 *  listing is already published. Returns how many were planned. */
export async function notifyWantedAnswered(itemId: string): Promise<number> {
  try {
    const { rows } = await pool.query<{
      response_id: string;
      wanted_id: string;
      wanted_title: string;
      buyer_id: string;
      email: string | null;
      item_title: string;
      price_cents: number;
      currency: string;
      condition: string;
    }>(
      `SELECT r.id AS response_id, w.id AS wanted_id, w.title AS wanted_title, w.buyer_id, b.email,
              i.title AS item_title, i.price_cents, i.currency, i.condition
         FROM wanted_responses r
         JOIN wanted_items w ON w.id = r.wanted_item_id
         JOIN sellers b ON b.id = w.buyer_id
         JOIN items i ON i.id = r.item_id
        WHERE r.item_id = $1 AND r.published_at IS NOT NULL
          AND i.status = 'active' AND w.status = 'active' AND w.expires_at > now()`,
      [itemId],
    );
    let planned = 0;
    for (const row of rows) {
      const id = await planAccountNotification({
        recipientId: row.buyer_id,
        toEmail: row.email,
        eventType: "buyer.wanted_answered",
        role: "buyer",
        subject: renderBuyerWantedAnswered({ wantedTitle: row.wanted_title, itemTitle: row.item_title }).subject,
        payload: {
          item_id: itemId,
          item_title: row.item_title,
          wanted_id: row.wanted_id,
          wanted_title: row.wanted_title,
          amount_cents: row.price_cents,
          currency: row.currency,
          condition: row.condition,
        },
        dedupeKey: `wanted_answered:${row.response_id}`,
      });
      if (id) planned += 1;
    }
    return planned;
  } catch (err) {
    console.error("wanted answer notice failed (listing unaffected)", err instanceof Error ? err.message : err);
    return 0;
  }
}
