// What similar second-hand items are being sold for, to help a seller choose a price. Counts over
// active listings (ours and those seen on other marketplaces): asking prices, never sold ones.

import { categoryFilterNames, resolveCategory } from "./categories.js";
import { pool } from "./db.js";
import { externalGoUrl } from "./external/chat-read.js";
import { accessoryTitle, asksForAccessory, EXTERNAL_VISIBLE, searchWords, titleHasWord } from "./external/search.js";
import { computeFmv, conditionBand } from "./extraction.js";
import { availabilityVisibleSql, FEED_VISIBLE } from "./items.js";

/** With fewer, one odd price decides the range. */
export const MIN_COMPARABLES = 5;
const SAMPLES = 5;
/** Above this ratio between its ends, a range mixes different things. */
const WIDE_RATIO = 3;

const NO_ACCESSORIES =
  "No price for parts and accessories: many titles that name one sell the main item with it included. search_items shows them.";

export interface PriceSuggestionInput {
  q: string;
  category?: string;
  condition?: string;
  currency: string;
  /** Leaves out the caller's own listings: they say nothing about the market. */
  sellerId?: string;
}

export interface PriceSuggestion {
  suggestion: { min_cents: number; max_cents: number; median_cents: number; currency: string } | null;
  comparables_count: number;
  basis: "asking_prices";
  examples: Array<{ title: string; price_cents: number; condition: string; url: string }>;
  note: string;
}

/** Null for an unknown category. */
export async function suggestPrice(input: PriceSuggestionInput): Promise<PriceSuggestion | null> {
  const params: unknown[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;
  const words = searchWords(input.q);
  const currency = input.currency.toUpperCase();

  // The title must name every word: a description mentions many things that are not for sale.
  const where = [`currency = ${bind(currency)}`, "price_cents > 0", ...words.map((word) => titleHasWord(word, bind))];
  where.push(`NOT ${accessoryTitle(words, bind)}`);
  if (input.condition) where.push(`condition = ANY(${bind(conditionBand(input.condition))})`);
  if (input.category) {
    const category = await resolveCategory(input.category);
    if (!category) return null;
    where.push(`category = ANY(${bind(await categoryFilterNames(category.canonical))})`);
  }
  if (words.length === 0) return summarize([], currency);
  // "iPhone 12 + case" sells a phone. Titles cannot tell it from a case, so any range would mislead.
  if (asksForAccessory(words)) return { ...summarize([], currency), note: NO_ACCESSORIES };

  const { rows } = await pool.query<ComparableRow>(
    `SELECT id, title, price_cents::float8 AS price_cents, condition, own FROM (
       SELECT id, title, price_cents::bigint, currency, condition, category, observed_at AS seen_at, false AS own
         FROM external_listings
        WHERE ${EXTERNAL_VISIBLE} AND price_basis = 'fixed'
       UNION ALL
       SELECT i.id, i.title, i.price_cents::bigint, i.currency, i.condition, i.category, i.updated_at, true
         FROM items i
        WHERE i.status = 'active' AND ${FEED_VISIBLE} AND ${availabilityVisibleSql()}
          AND i.seller_id IS DISTINCT FROM ${bind(input.sellerId ?? null)}::uuid
     ) listings
     WHERE ${where.join(" AND ")}
     ORDER BY seen_at DESC, id`,
    params,
  );
  return summarize(rows, currency);
}

interface ComparableRow {
  id: string;
  title: string;
  price_cents: number;
  condition: string;
  own: boolean;
}

function summarize(rows: ComparableRow[], currency: string): PriceSuggestion {
  const counted = { comparables_count: rows.length, basis: "asking_prices" as const };
  if (rows.length < MIN_COMPARABLES) {
    return {
      suggestion: null,
      ...counted,
      examples: rows.map(toExample),
      note: "Too few similar items to suggest a price. Try fewer or more general words, or leave out condition.",
    };
  }
  const range = computeFmv(rows.map((row) => row.price_cents), currency);
  const min = range.min_cents ?? 0;
  const max = range.max_cents ?? 0;
  const byPrice = [...rows].sort((a, b) => a.price_cents - b.price_cents);
  const median = byPrice[Math.floor((byPrice.length - 1) / 2)].price_cents;
  // Examples people can check: the ones priced closest to the middle.
  const examples = [...rows]
    .sort((a, b) => Math.abs(a.price_cents - median) - Math.abs(b.price_cents - median))
    .slice(0, SAMPLES)
    .map(toExample);
  return {
    suggestion: { min_cents: min, max_cents: max, median_cents: median, currency },
    ...counted,
    examples,
    note:
      "Half of the similar items for sale ask for a price in this range. These are asking prices, not sold ones." +
      (max > min * WIDE_RATIO ? " The range is wide, so it likely mixes different items: add the model, size or storage." : ""),
  };
}

function toExample(row: ComparableRow): PriceSuggestion["examples"][number] {
  const page = externalGoUrl(row.id).replace("/go/", row.own ? "/item/" : "/external/");
  return { title: [...row.title].slice(0, 120).join(""), price_cents: row.price_cents, condition: row.condition, url: page };
}
