// THI-4896 spec §7: /img/items variant route — grammar, generation, caching,
// fallthrough, abuse limits. No DB: the handler only touches UPLOADS_DIR (a
// temp dir per run) and sharp. The app below mirrors src/index.ts mount order
// (variant route BEFORE express.static).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import type { Server } from "node:http";
import sharp from "sharp";
import {
  imageVariantHandler,
  parseVariantRequest,
  purgeVariants,
  variantCachePath,
  variantGenerationLimiter,
  variantSemaphore,
  VARIANT_WIDTHS,
} from "../src/image-variants.js";
import { listenLocal } from "./listen-local.js";

let uploads: string;
let stored: string; // {uploads}/items/{base}.jpg fixture
const BASE = "3f2a94c1-0000-4000-8000-000000000000-kx3j.jpg";

async function writeFixture(width: number, height: number): Promise<void> {
  await mkdir(path.join(uploads, "items"), { recursive: true });
  const buf = await sharp(
    await sharp({ create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 } } }).jpeg().toBuffer(),
  ).toBuffer();
  await writeFile(stored, buf);
}

function buildApp(): Promise<Server> {
  const app = express();
  app.get("/img/items/:name", imageVariantHandler);
  app.use("/img", express.static(uploads, { maxAge: "30d", immutable: true }));
  return listenLocal(app);
}

async function get(name: string): Promise<{ status: number; headers: Record<string, string | undefined>; body: Buffer }> {
  const server = await buildApp();
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/img/items/${name}`);
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()) as Record<string, string | undefined>,
      body: Buffer.from(await res.arrayBuffer()),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const LADDER_SAMPLE: Array<[string, ReturnType<typeof parseVariantRequest>]> = [
  ["a-kx3j.jpg.w640.webp", { base: "a-kx3j.jpg", width: 640, format: "webp" }],
  ["a-kx3j.jpg.w1920.avif", { base: "a-kx3j.jpg", width: 1920, format: "avif" }],
  ["a-kx3j.png.w320.jpg", { base: "a-kx3j.png", width: 320, format: "jpg" }],
  // rejects: off-ladder widths, unknown formats, weird shapes, traversal
  ["a-kx3j.jpg.w500.webp", null],
  ["a-kx3j.jpg.w640.png", null],
  ["a-kx3j.jpg.w64.webp", null], // too few digits
  ["a-kx3j.jpg.w64000.webp", null], // too many digits
  ["..%2F..%2Fetc%2Fpasswd.w640.webp", null], // decoded to ../.. — no separators allowed
  ["a..jpg.w640.webp", null], // base must be {wordchars}-{dot}{ext}
  ["plain-kx3j.jpg", null], // original file, not a variant
  [".w640.webp", null],
];

describe("parseVariantRequest", () => {
  it("accepts exactly the published grammar and rejects everything else", () => {
    for (const [input, expected] of LADDER_SAMPLE) {
      expect(parseVariantRequest(input), input).toEqual(expected);
    }
  });

  it("accepts every published ladder width", () => {
    for (const w of VARIANT_WIDTHS) {
      expect(parseVariantRequest(`a-kx3j.jpg.w${w}.webp`)?.width).toBe(w);
    }
  });
});

describe("GET /img/items/:name variants", () => {
  beforeEach(async () => {
    uploads = await mkdtemp(path.join(tmpdir(), "thi4896-"));
    process.env.UPLOADS_DIR = uploads; // uploadsDir() reads the env per call
    stored = path.join(uploads, "items", BASE);
    variantGenerationLimiter.reset();
    await writeFixture(1200, 800);
  });

  afterEach(async () => {
    await rm(uploads, { recursive: true, force: true });
  });

  it("generates a webp variant at the requested width with immutable caching", async () => {
    const res = await get(`${BASE}.w640.webp`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/webp");
    expect(res.headers["cache-control"]).toBe("public, max-age=2592000, immutable");
    expect(res.body.subarray(0, 4).toString("latin1")).toBe("RIFF");
    const meta = await sharp(res.body).metadata();
    expect(meta.width).toBe(640);
    expect(meta.height).toBeLessThanOrEqual(640);
  });

  it("generates avif and jpeg variants with the right content types", async () => {
    const avif = await get(`${BASE}.w640.avif`);
    expect(avif.status).toBe(200);
    expect(avif.headers["content-type"]).toBe("image/avif");
    expect(avif.body.subarray(4, 12).toString("latin1")).toContain("avif");

    const jpg = await get(`${BASE}.w640.jpg`);
    expect(jpg.status).toBe(200);
    expect(jpg.headers["content-type"]).toBe("image/jpeg");
    expect(jpg.body[0]).toBe(0xff);
    expect(jpg.body[1]).toBe(0xd8);
  });

  it("does not enlarge: a 1920 request on a small original still fills its cache slot", async () => {
    await writeFixture(200, 150);
    const res = await get(`${BASE}.w1920.webp`);
    expect(res.status).toBe(200);
    expect((await sharp(res.body).metadata()).width).toBe(200);
    // deterministic same URL → cached for every later request
    const cached = await readFile(variantCachePath({ base: BASE, width: 1920, format: "webp" }));
    expect(cached.length).toBe(res.body.length);
  });

  it("serves repeat requests from the disk cache, not regeneration", async () => {
    const first = await get(`${BASE}.w320.webp`);
    expect(first.status).toBe(200);
    // Swap the source under the warm cache: a regeneration would encode the
    // new pixels into different bytes; a cache hit serves the first output.
    await writeFixture(2000, 1200);
    const second = await get(`${BASE}.w320.webp`);
    expect(second.status).toBe(200);
    expect(second.body.equals(first.body)).toBe(true);
  });

  it("404s a variant whose base photo is gone even on a warm cache (invalidation)", async () => {
    // Regression: the cache must never outlive its photo — fails against code
    // that serves cache hits without checking the base.
    const warm = await get(`${BASE}.w640.webp`);
    expect(warm.status).toBe(200);
    await rm(stored);
    const after = await get(`${BASE}.w640.webp`);
    expect(after.status).toBe(404);
    expect(after.body.toString()).toBe("Not found.");
    expect(Object.keys(after.headers)).not.toContain("cache-control");
  });

  it("404s a variant of an unknown stored file with a fixed string", async () => {
    const res = await get(`nope-kx3j.jpg.w640.webp`);
    expect(res.status).toBe(404);
    expect(res.body.toString()).toBe("Not found.");
    expect(Object.keys(res.headers)).not.toContain("cache-control");
  });

  it("falls through for original filenames — static serving is unchanged", async () => {
    const res = await get(BASE);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cache-control"]).toBe("public, max-age=2592000, immutable");
  });

  it("falls through (→ static 404) for malformed and off-ladder variant names", async () => {
    expect((await get(`${BASE}.w500.webp`)).status).toBe(404);
    expect((await get(`${BASE}.w640.png`)).status).toBe(404);
    expect((await get(`../secrets.jpg.w640.webp`)).status).toBe(404);
  });

  it("429s generation past the per-IP budget (cache hits stay open)", async () => {
    // warm one variant while the bucket is full
    const warm = await get(`${BASE}.w960.jpg`);
    expect(warm.status).toBe(200);
    variantGenerationLimiter.reset();
    // req.ip is the socket address (IPv4-mapped form included depending on the
    // listener) — drain both shapes so the handler's bucket is empty either way.
    for (const key of ["ip:127.0.0.1", "ip:::ffff:127.0.0.1"]) {
      while (variantGenerationLimiter.allow(key)) {
        /* exhaust the 60/min bucket */
      }
    }
    const res = await get(`${BASE}.w640.webp`);
    expect(res.status).toBe(429);
    // the warmed variant still serves after the bucket is empty
    const cached = await get(`${BASE}.w960.jpg`);
    expect(cached.status).toBe(200);
    expect(cached.body.equals(warm.body)).toBe(true);
  });

  it("503s when the generation semaphore is saturated", async () => {
    expect(variantSemaphore.tryAcquire()).toBe(true);
    expect(variantSemaphore.tryAcquire()).toBe(true);
    try {
      const res = await get(`${BASE}.w640.webp`);
      expect(res.status).toBe(503);
    } finally {
      variantSemaphore.release();
      variantSemaphore.release();
    }
  });
});

describe("purgeVariants (invalidation on delete)", () => {
  const OTHER = "3f2a94c1-0000-4000-8000-000000000000-zz9k.png";

  beforeEach(async () => {
    uploads = await mkdtemp(path.join(tmpdir(), "thi4896-purge-"));
    process.env.UPLOADS_DIR = uploads;
    stored = path.join(uploads, "items", BASE);
    variantGenerationLimiter.reset();
    await writeFixture(1200, 800);
  });

  afterEach(async () => {
    await rm(uploads, { recursive: true, force: true });
  });

  it("removes every cached variant of the stored file and no other photo's", async () => {
    expect((await get(`${BASE}.w640.webp`)).status).toBe(200);
    expect((await get(`${BASE}.w320.jpg`)).status).toBe(200);
    // a second photo with a cache slot, to prove the ${stored}.w prefix cannot
    // over-match onto another photo's variants
    const otherBuf = await sharp(
      await sharp({ create: { width: 900, height: 600, channels: 3, background: { r: 40, g: 90, b: 200 } } }).png().toBuffer(),
    ).toBuffer();
    await writeFile(path.join(uploads, "items", OTHER), otherBuf);
    expect((await get(`${OTHER}.w640.webp`)).status).toBe(200);

    await purgeVariants(BASE);

    await expect(readFile(variantCachePath({ base: BASE, width: 640, format: "webp" }))).rejects.toThrow();
    await expect(readFile(variantCachePath({ base: BASE, width: 320, format: "jpg" }))).rejects.toThrow();
    expect(await readFile(variantCachePath({ base: OTHER, width: 640, format: "webp" }))).toBeTruthy();
  });

  it("is a no-op when the cache directory does not exist yet", async () => {
    await rm(path.join(uploads, "items", ".variants"), { recursive: true, force: true });
    await expect(purgeVariants(BASE)).resolves.toBeUndefined();
  });
});
