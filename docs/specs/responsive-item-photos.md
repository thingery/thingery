# Spec — Responsive item photos: resized variants + srcset/sizes

Additive feature: the public server serves resized image variants of stored item
photos, and the website's `ItemPhoto` component consumes them via
`srcset`/`sizes`.

## 1. Problem

`/img/items/*` is served by `express.static` at original size (~350 KB JPEGs) inside
small card slots. Lighthouse estimates ~1.9 MB savings on the home page and ~970 KB
on an item page. Two deliverables:

1. Public server: resized image variants with modern-format preference and
   immutable caching.
2. Platform `ItemPhoto`: emit `srcset`/`sizes` (plain `<img>`/`<picture>`, no
   `next/image` — its inline styles violate the platform CSP).

## 2. Context and constraints

- Stored files live at `UPLOADS_DIR/items/{itemId}-{ts36}.{ext}` (itemId is a UUID),
  written only by the upload re-encode pipeline: already auto-oriented, ≤ 2000×2000,
  ≤ 5 MB, metadata-stripped, magic-byte validated. Stored names are immutable
  (timestamped; deletes unlink the file), so a URL is a stable content identity.
- `sharp` is already a dependency; `src/images.ts` sets the process-wide libvips
  loader allowlist (JPEG/PNG/WebP/GIF buffers only), `concurrency(2)`, `cache(false)`.
  Variant generation decodes only our own sanitized stored files — the hostile-input
  surface is the same class the upload path already guards.
- Serving today: `app.use("/img", express.static(uploadsDir(), { maxAge: "30d", immutable: true }))`
  in `src/index.ts` (outside the protected `src/routes.ts` router). Prod Caddy routes
  `/img/*` on thingery.dev straight to this server; the platform never proxies it in
  production.
- Platform CSP `img-src 'self' https: blob:` — variant URLs stay same-origin under
  `/img/items/`, so **no CSP change** is needed or made.
- Sellers also attach external `https://` image URLs; those cannot be resized and
  must keep flowing through unchanged.

## 3. Proposed design

### 3.1 Variant URL grammar (server)

    /img/items/{stored}.{suffix}
    {stored} := {itemId}-{ts36}.{jpg|png|webp|gif}   (existing stored name)
    {suffix} := .w{W}.{webp|avif|jpg}

Example: `/img/items/3f2a…-kx3j.jpg.w640.webp`. A request path is a variant iff it
matches `^{stored}\.w(\d{2,4})\.(webp|avif|jpg)$` **and** the width is in the
published ladder:

    W ∈ { 320, 640, 960, 1440, 1920 }   (allowlist; ≤ MAX_DIMENSION 2000)

Non-matching names fall through to `express.static` exactly as today — original-file
serving behavior is untouched, and the two namespaces cannot collide (a stored name
can never contain a second `.w\d+.{ext}` tail).

### 3.2 Handler (new `src/image-variants.ts`, wired in `src/index.ts`)

`GET /img/items/:name` registered **before** the static mount:

1. `parseVariantRequest(name)` → `{ base, width, format }` or null → `next()`
   (falls through to static).
2. Cache hit: `UPLOADS_DIR/items/.variants/{base}.w{W}.{fmt}` exists →
   `res.sendFile` with `Cache-Control: public, max-age=2592000, immutable` and the
   format's Content-Type. Cache hits are unthrottled (cost = sendFile).
3. Cache miss: per-IP token bucket (`RateLimiter(60, 60s)`, same posture as the
   other per-IP limits) →
   429 fixed string when exhausted. Then acquire a `FastFailSemaphore(2)` (same
   pattern/cap as the upload re-encode; saturated → 503 fixed string, no queue).
4. Generate: read the stored file (ENOENT → 404 fixed string), then
   `sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "warning", sequentialRead: true, animated: false })`
   `.resize({ width: W, withoutEnlargement: true })` encoded as
   webp q80 / avif q60 / jpeg q82+mozjpeg. No `.withMetadata()` — nothing survives.
5. Persist atomically (tmp name + rename) into `.variants/`, then send the buffer
   with the same cache headers. Any generation error → 404 fixed string + one-line
   server log (a stored file that cannot be decoded is effectively missing; no
   negative caching).

`.variants/` is a dot-directory: `express.static`'s default dotfiles policy never
serves it, so variants are reachable only through the handler. Variants never
outlive their photo: the delete route purges the photo's cached variants
(best-effort readdir + `${stored}.w` prefix match — stored names are
server-generated, so the prefix can only match this photo's own variants), and
the handler additionally answers the fixed 404 on a cache hit whose base file
is gone (defense-in-depth that covers every deletion path, present or future).
Orphaned variant files on disk (missed purges, crashes) are best-effort residue,
same posture as the documented delete-route residue — cleanup is a follow-up,
not in this change.

### 3.3 Platform `ItemPhoto`

When `src` is a server-stored photo (`/img/items/{stored}`), render inside the
existing `<picture>`:

- `<source type="image/avif" srcSet={avifLadder} sizes>` (browser picks it first,
  falls through on unsupported)
- `<source type="image/webp" srcSet={webpLadder} sizes>`
- `<img src={original} srcSet={jpegLadder} sizes>` — original URL stays the `src`:
  worst case is today's behavior, and the SSR-safe `onError`/ref fallback logic is
  unchanged (fires only when all candidates fail).

Ladder URLs follow §3.1. External `https://` URLs render exactly as today (single
`<img>`), so seller-supplied photos and CSP posture are untouched. New optional
`sizes` prop; call sites:

| Call site | `sizes` |
| --- | --- |
| BrowseFeedCard (feed cards) | `(max-width: 47.99rem) 100vw, 50vw` |
| ItemGallery hero | `(max-width: 47.99rem) 100vw, 60vw` |
| ItemGallery thumbs, WantedScreens reference thumbs | `96px` |
| SellerProfileScreen grid | `(max-width: 47.99rem) 50vw, 25vw` |
| ExternalDetailScreen | external URLs — unchanged |

## 4. Data model changes

None. Variants are files under `UPLOADS_DIR/items/.variants/`, derived from
immutable stored files; no DB columns, no migration.

## 5. API / MCP tool changes

- None to the MCP surface (`get_item` etc. keep returning stored URLs; agents that
  want variants can construct them by the documented grammar — docs follow-up).
- One widened public GET surface: `/img/items/:name` now accepts variant names per
  §3.1; the security posture for that surface is §6.

## 6. Abuse limits and security posture

- Input is always a server-written, already-sanitized stored image; the request only
  picks width (allowlist, 5 values) and format (3 values) — no client-controlled
  decode parameters, no arbitrary paths (grammar forbids `/`, `\`, leading dot;
  `path.basename` belt-and-braces).
- CPU: per-IP 60 generations/min; global FastFailSemaphore(2) load-sheds with 503;
  `sharp.concurrency(2)` bounds threads. Cache hits bypass all of it.
- Data retention: a deleted photo's variants stop serving — delete route purges
  the photo's cache entries (prefix match, see §3.2) and the handler refuses
  cache hits whose base file is gone (fixed 404, no cache headers).
- Headers: immutable 30-day cache lets Caddy/CDNs cache variants; Content-Type fixed
  per format; no reflection of request content in errors.
- Unchanged: upload quota/validation pipeline, static original serving. Delete
  route: behavior extended only by the best-effort variant purge after the
  existing stored-file unlink.

## 7. Test plan

Public repo (vitest, no DB): grammar parse/reject table; variant generation from a
real fixture JPEG (width ≤ requested, correct magic bytes/Content-Type); cache-hit
second request served without regeneration (source swapped under a warm cache);
immutable header; 404 unknown base; 404 on a warm cache whose base was deleted
(cache never outlives its photo); delete-route purge removes only that photo's
variants (regression: fails on code without purge/base-check); non-variant names
fall through; traversal-shaped names rejected; limiter 429; semaphore 503.
Platform repo: server URL renders `<source>` pairs + jpeg `srcset`/`sizes`; external
URL renders today's markup; failure fallback and eager/priority behavior preserved.

## 8. Rollout and rollback

Additive-only: new module + one mount line before the existing static mount.
Rollback = revert the mount line (variants become dead files; originals serve as
today). No schema, no API break, no data backfill; existing `<img src>` URLs keep
working everywhere forever.

## 9. Open questions

- AVIF encode latency (q60) is 3–10× WebP; acceptable behind the semaphore + disk
  cache, revisit only if prod generation latency shows in logs.
- Variant residue GC (orphans after photo delete) — follow-up issue if disk growth
  ever matters (variants are 10–50 KB each).

## 10. PR-sized implementation steps

1. Public repo: `src/image-variants.ts` + handler + limiter + wiring in
   `src/index.ts` + tests (~250 lines).
2. Platform repo: `ItemPhoto` srcset/sizes + call-site `sizes` + tests (~120 lines).
