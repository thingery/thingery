// The seller's changes to the photos of a listing: remove one, put them in another order. The same
// rules serve the web routes and the MCP tools (THI-308 PR 4, Security THI-314 F4–F7).
//
// items.images is the source of truth; files on disk are best-effort residue.

import { unlink } from "node:fs/promises";
import path from "node:path";
import { pool } from "./db.js";
import { purgeVariants } from "./image-variants.js";
import { uploadsDir } from "./images.js";
import { RateLimiter } from "./rate-limit.js";

/** 60 changes per seller per hour, in a bucket of their own: moving photos around must never eat
 *  the upload quota (F6). The web and the MCP draw from the same one. */
export const imageMutationLimiter = new RateLimiter(60, 60 * 60_000);

export const PHOTO_NEEDED_WARNING = "This listing is hidden from search until you add a photo.";

/** Photos stored here; any other member of images[] is an external URL. */
const STORED_PREFIX = "/img/items/";

/** F4: the only string that may ever reach path.join below. Generated names are
 *  `{itemId}-{base36}.{ext}`, so `[\w.-]` covers every stored file; the explicit basename and
 *  separator checks are belt-and-braces on top. */
function validStoredFilename(filename: string): boolean {
  return (
    filename.length > 0 &&
    filename.length <= 300 &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    filename !== "." &&
    filename !== ".." &&
    path.basename(filename) === filename &&
    /^[\w.-]+$/.test(filename)
  );
}

export type RemovePhotoOutcome =
  | { kind: "removed"; images: string[]; visible: boolean }
  | { kind: "invalid_reference" }
  | { kind: "not_found" };

/** `reference` is a stored file's name or the exact URL of an external photo. */
export async function removeItemPhoto(sellerId: string, itemId: string, reference: string): Promise<RemovePhotoOutcome> {
  // An external URL is matched exactly against images[] and never touches the filesystem.
  const external = /^https?:\/\//i.test(reference);
  if (!external && !validStoredFilename(reference)) return { kind: "invalid_reference" };
  const member = external ? reference : `${STORED_PREFIX}${reference}`;

  // F5: membership, ownership and removal are one atomic statement, so a photo appended meanwhile
  // is never lost. No such item, not this seller's and not a member all answer the same (F7).
  const { rows } = await pool.query<{ images: string[]; photo_required: boolean }>(
    `UPDATE items SET images = array_remove(images, $2)
     WHERE id = $1 AND seller_id = $3 AND $2 = ANY(images)
     RETURNING images, photo_required`,
    [itemId, member, sellerId],
  );
  if (rows.length === 0) return { kind: "not_found" };

  // F4: unlink only a stored file of THIS item, and only once the row is updated. A failed unlink
  // is a logged warning.
  if (member.startsWith(`${STORED_PREFIX}${itemId}-`)) {
    await unlink(path.join(uploadsDir(), "items", reference)).catch((err: unknown) => {
      console.warn(`[images] best-effort unlink of stored photo failed: ${(err as Error).message}`);
    });
    // Resized copies must stop serving once the photo is gone.
    await purgeVariants(reference);
  }
  const { images, photo_required } = rows[0];
  return { kind: "removed", images, visible: !photo_required || images.length > 0 };
}

export type ReorderPhotosOutcome =
  | { kind: "reordered"; images: string[] }
  | { kind: "not_found" }
  | { kind: "different_set" }
  | { kind: "changed_meanwhile"; images: string[] };

/** `next` must hold exactly the current photos: order is the only thing this can change. */
export async function reorderItemPhotos(sellerId: string, itemId: string, next: string[]): Promise<ReorderPhotosOutcome> {
  const read = async () =>
    (await pool.query<{ images: string[] }>("SELECT images FROM items WHERE id = $1 AND seller_id = $2", [itemId, sellerId])).rows[0];
  const current = await read();
  if (!current) return { kind: "not_found" };

  const sortedCurrent = [...current.images].sort();
  const sortedNext = [...next].sort();
  if (sortedCurrent.length !== sortedNext.length || sortedCurrent.some((photo, i) => photo !== sortedNext[i])) {
    return { kind: "different_set" };
  }
  // F5: the write lands only on the exact array that was checked above. Sending the same order
  // twice is harmless.
  const { rows } = await pool.query<{ images: string[] }>(
    "UPDATE items SET images = $3 WHERE id = $1 AND seller_id = $2 AND images = $4 RETURNING images",
    [itemId, sellerId, next, current.images],
  );
  if (rows.length === 0) return { kind: "changed_meanwhile", images: (await read())?.images ?? [] };
  return { kind: "reordered", images: rows[0].images };
}
