// THI-4896: resized item-photo variants for responsive <img srcset> — spec
// docs/specs/responsive-item-photos.md (Security + CEO sign-off gating merge).
//
// Variant URL grammar (mounted at GET /img/items/:name BEFORE the express.static
// mount in src/index.ts; every non-matching name falls through and is served
// exactly as before):
//
//   /img/items/{stored}.w{W}.{webp|avif|jpg}
//
// {stored} is an existing re-encoded upload ({itemId}-{ts36}.{ext}), so a variant
// URL is a pure function of an immutable stored file + an allowlisted width +
// a fixed format — safe to cache `immutable`. Generation decodes only files this
// server's own upload pipeline already sanitized (THI-156: magic-byte validated,
// ≤ 2000×2000, ≤ 5 MB, metadata-stripped), never client-supplied bytes; the
// process-wide libvips loader allowlist set in src/images.ts applies here too.
//
// Abuse posture (spec §6): widths are a 5-value allowlist, formats a 3-value set,
// the path grammar admits no separators or leading dots, generations are per-IP
// rate-limited and globally load-shed by a FastFailSemaphore, and hits come off a
// dot-directory disk cache express.static can never serve directly.

import { readFile, rename, writeFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import sharp from "sharp";
import { FastFailSemaphore, MAX_INPUT_PIXELS, uploadsDir } from "./images.js";
import { RateLimiter } from "./rate-limit.js";

/** Published width ladder (srcset candidates); every request width must be in it. */
export const VARIANT_WIDTHS = [320, 640, 960, 1440, 1920] as const;
export type VariantFormat = "webp" | "avif" | "jpg";

const VARIANT_RE = /^([\w-]+\.[A-Za-z0-9]{2,4})\.w(\d{2,4})\.(webp|avif|jpg)$/;
const WIDTH_SET = new Set<number>(VARIANT_WIDTHS);

const CONTENT_TYPE: Record<VariantFormat, string> = {
  webp: "image/webp",
  avif: "image/avif",
  jpg: "image/jpeg",
};

/** THI-4896 abuse limit: 60 generations/min/IP — cache hits are unthrottled. */
export const variantGenerationLimiter = new RateLimiter(60, 60_000);
/** Same load-shed pattern/cap as the upload re-encode (src/images.ts). */
export const variantSemaphore = new FastFailSemaphore(2);

export interface ParsedVariant {
  base: string;
  width: number;
  format: VariantFormat;
}

/**
 * Parses a variant filename against the spec grammar. Anything else (original
 * filenames, traversal shapes, off-ladder widths, unknown formats) → null so the
 * caller falls through to express.static / 404 exactly as before this module.
 */
export function parseVariantRequest(name: string): ParsedVariant | null {
  const match = VARIANT_RE.exec(name);
  if (!match) return null;
  const [, base, width, format] = match;
  const w = Number(width);
  // Belt-and-braces mirroring validStoredFilename: the basename gate can never
  // fire for VARIANT_RE matches (no separators/leading dots possible), but keep
  // the explicit check so future grammar edits fail closed.
  if (base.length === 0 || path.basename(base) !== base) return null;
  if (!WIDTH_SET.has(w)) return null;
  return { base, width: w, format: format as VariantFormat };
}

/** on-disk variant cache path: UPLOADS_DIR/items/.variants/{base}.w{W}.{fmt} */
export function variantCachePath(v: ParsedVariant): string {
  return path.join(uploadsDir(), "items", ".variants", `${v.base}.w${v.width}.${v.format}`);
}

/**
 * Invalidation on delete (Security review, required fix): a deleted photo's
 * cached variants must stop being served, so the delete route purges them
 * here. Stored names are server-generated ({itemId}-{ts36}.{ext}) and variant
 * cache filenames are exactly `{stored}.w{W}.{fmt}`, so the `${stored}.w`
 * prefix can only match this photo's own variants — never another photo's.
 * Best-effort like the original unlink (a failed purge is a logged warning;
 * the handler's base-existence check on cache hits backstops every missed
 * purge, so a deleted photo can never be served from this cache).
 */
export async function purgeVariants(stored: string): Promise<void> {
  const dir = path.join(uploadsDir(), "items", ".variants");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // no cache directory yet — nothing to purge
  }
  for (const name of names) {
    if (name.startsWith(`${stored}.w`)) {
      await unlink(path.join(dir, name)).catch((err: unknown) => {
        console.warn(`[image-variants] variant purge failed for ${name}: ${(err as Error).message}`);
      });
    }
  }
}

function headersFor(res: Response, format: VariantFormat, length?: number): void {
  // Matches express.static({ maxAge: "30d", immutable: true }) on the original mount.
  res.set("Cache-Control", "public, max-age=2592000, immutable");
  res.set("Content-Type", CONTENT_TYPE[format]);
  res.set("X-Content-Type-Options", "nosniff");
  if (length !== undefined) res.set("Content-Length", String(length));
}

function encodeVariant(pipeline: ReturnType<typeof sharp>, format: VariantFormat): ReturnType<typeof sharp> {
  switch (format) {
    case "webp":
      return pipeline.webp({ quality: 80 });
    case "avif":
      return pipeline.avif({ quality: 60 });
    case "jpg":
      return pipeline.jpeg({ quality: 82, mozjpeg: true });
  }
}

/**
 * Express handler for GET /img/items/:name, registered before the /img static
 * mount. Non-variant names → next() (static serving, unchanged). Variant names →
 * cache-hit sendFile, or rate-limited + load-shed generation into the dot-directory
 * cache, then send. Every failure answers a fixed 404 string with no request echo.
 */
export async function imageVariantHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Express 5's param typing admits string[] (wildcards); :name is a single segment
  // here, so anything array-shaped just fails the grammar and falls through.
  const raw = req.params.name;
  const variant = parseVariantRequest(typeof raw === "string" ? raw : "");
  if (!variant) {
    next();
    return;
  }
  const cached = variantCachePath(variant);
  // A cache hit answers only while the base photo still exists (invalidation
  // defense-in-depth): if any delete path ever misses the purge above, the
  // cache alone must never keep serving a deleted photo's bytes. One stat per
  // hit — sendFile-parity cost. Base gone → the same fixed 404 as a
  // generation-time ENOENT, with no cache headers.
  const [hit, basePresent] = await Promise.all([
    readFile(cached).catch(() => null),
    stat(path.join(uploadsDir(), "items", variant.base)).then(
      () => true,
      () => false,
    ),
  ]);
  if (!basePresent) {
    res.status(404).type("text/plain").send("Not found.");
    return;
  }
  if (hit) {
    headersFor(res, variant.format, hit.length);
    res.status(200).end(hit);
    return;
  }
  // Abuse limits apply to generation work only — a warm cache is sendFile-cheap.
  const ip = req.ip ?? "unknown";
  if (!variantGenerationLimiter.allow(`ip:${ip}`)) {
    res.status(429).type("text/plain").send("Too many image variant requests — try again later.");
    return;
  }
  if (!variantSemaphore.tryAcquire()) {
    res.status(503).type("text/plain").send("Image server is busy — try again shortly.");
    return;
  }
  try {
    const source = await readFile(path.join(uploadsDir(), "items", variant.base)).catch(() => null);
    if (!source) {
      res.status(404).type("text/plain").send("Not found.");
      return;
    }
    const output = await encodeVariant(
      sharp(source, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: "warning",
        sequentialRead: true,
        animated: false, // still-image variant, first frame only — constructor default, explicit
      }).resize({ width: variant.width, withoutEnlargement: true }),
      variant.format,
    ).toBuffer();
    // Atomic-ish cache fill: never leave a torn file where a cache hit would read it.
    await mkdir(path.dirname(cached), { recursive: true });
    const tmp = `${cached}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(tmp, output);
    await rename(tmp, cached);
    headersFor(res, variant.format, output.length);
    res.status(200).end(output);
  } catch (err) {
    console.warn(`[image-variants] generation failed for ${variant.base}: ${(err as Error).message}`);
    res.status(404).type("text/plain").send("Not found.");
  } finally {
    variantSemaphore.release();
  }
}
