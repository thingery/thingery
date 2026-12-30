// How a text search finds and orders external listings. One place for the three readers: the MCP
// and chat search (chat-read.ts) and the web's internal endpoint (routes.ts).
//
// Titles come from many shops and languages, so matching is on words, not on the whole phrase, and
// the order puts the thing itself before parts and accessories for it. Everything reaches SQL as a
// parameter.

import { categoryFilterNames, resolveCategory } from "../categories.js";

/** What people may see: live offers, and those not confirmed lately. */
export const EXTERNAL_VISIBLE = "status IN ('active', 'stale')";

const MAX_WORDS = 8;

/** Words that say how someone asks, not what they want. */
const FILLER = new Set([
  "a", "an", "and", "buy", "cheap", "for", "in", "of", "on", "or", "secondhand", "size", "the", "to", "used", "with",
]);

/** A title with one of these words is usually a part or an accessory. In the languages of our sources. */
const ACCESSORY = [
  "adapt[eo]r", "akku", "accu", "batter(y|ies|ia|ie)", "bater[íi]a", "cables?", "c[âa]bles?", "cavo", "kabel",
  "capa", "capinha", "carcasa", "cargador", "caricabatterie", "caricatore", "carregador", "cases?", "charger",
  "chargeur", "coque", "correa", "covers?", "custodia", "display", "[ée]cran", "[ée]tui", "flex", "funda",
  "halterung", "hoesje", "houder", "housse", "ladeger[äa]t", "ladekabel", "lcd", "motherboard", "mount",
  "netzteil", "oplader", "pantalla", "panzerglas", "parts?", "pel[íi]cula", "pellicola", "pi[èe]ces?",
  "placa base", "protectors?", "replacement", "repuesto", "ricambio", "scheda madre", "schermo", "sleeve",
  "soporte", "spare", "stand", "strap", "suporte", "support", "supporto", "tastatur", "vitre", "\\w*h[üu]llen?",
  "\\w*taschen?", "ersatz\\w*", "schutz\\w*",
].join("|");
/** "… for iPhone 12" is not an iPhone 12. */
const MADE_FOR = "for|f[üu]r|pour|para|per|voor|compatible|compatibile|kompatibel|passend";

/** The words to look for: letters and digits only, so none can carry a pattern of its own. */
export function searchWords(q: string): string[] {
  const words = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
  const meaningful = words.filter((word) => !FILLER.has(word));
  return (meaningful.length > 0 ? meaningful : words).slice(0, MAX_WORDS);
}

type Bind = (value: unknown) => string;

/** The title has a word that starts like this one. A number must be whole: "12" is not "128 GB". */
export function titleHasWord(word: string, bind: Bind): string {
  return `title ~* ${bind(`\\m${word}${/^\d+$/.test(word) ? "(?!\\d)" : ""}`)}`;
}

export function asksForAccessory(words: string[]): boolean {
  return new RegExp(`(^|\\s)(${ACCESSORY})(\\s|$)`, "iu").test(words.join(" "));
}

/** The title looks like a part or an accessory for what was asked. */
export function accessoryTitle(words: string[], bind: Bind): string {
  const madeFor = `\\m(${MADE_FOR})\\M.*${words[0] ?? ""}`;
  return `(title ~* ${bind(`\\m(${ACCESSORY})\\M`)} OR title ~* ${bind(madeFor)})`;
}

export interface TextMatch {
  /** Conditions to join with AND. */
  where: string[];
  /** The ORDER BY list, best match first and then the newest. Adds its own parameters, so call it
   *  once the conditions are complete: a count of the same rows must not carry them. */
  orderBy: () => string;
}

/**
 * Every word must be in the listing's text, or name its category ("nike shoes" finds a Nike item
 * filed under shoes). Adds the parameters of the conditions to `params`.
 */
export async function matchText(q: string, params: unknown[]): Promise<TextMatch> {
  const bind = (value: unknown) => `$${params.push(value)}`;
  const words = searchWords(q);
  if (words.length === 0) return { where: ["false"], orderBy: () => "id" };

  const where: string[] = [];
  const named: string[] = [];
  for (const word of words) {
    const like = bind(`%${word}%`);
    const anywhere = ["title", "brand", "model"].map((column) => `${column} ILIKE ${like}`);
    // A long text holds almost any short word inside another one ("lamp" in "clamp").
    anywhere.push(`description ~* ${bind(`\\m${word}`)}`);
    // Categories are named in the plural; people ask for one camera.
    const category = (await resolveCategory(word)) ?? (await resolveCategory(`${word}s`));
    if (category) {
      const names = await categoryFilterNames(category.canonical);
      named.push(...names);
      anywhere.push(`category = ANY(${bind(names)})`);
    }
    where.push(`(${anywhere.join(" OR ")})`);
  }
  return { where, orderBy: () => bestFirst(words, named, bind) };
}

function bestFirst(words: string[], namedCategories: string[], bind: Bind): string {
  const startsWord = words.map((word) => `(${titleHasWord(word, bind)})::int`);
  const order = [`(${startsWord.join(" + ")}) DESC`];
  // "camera" is a category too: a camera goes before the camera part of a phone.
  if (namedCategories.length > 0) order.push(`(category = ANY(${bind(namedCategories)})) DESC`);
  // Someone who asks for a case wants the cases first, as they come.
  if (!asksForAccessory(words)) order.push(accessoryTitle(words, bind));
  // What an item is comes early in its title; past the first 40 characters it says nothing.
  order.push(`LEAST(COALESCE(NULLIF(position(${bind(words[0])} in lower(title)), 0), 40), 40)`);
  order.push("observed_at DESC", "id DESC");
  return order.join(", ");
}
