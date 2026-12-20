// THI-4759 — external listing descriptions must be stored as plain text.
//
// Some source APIs carry HTML in seller copy (verified 2026-12-20 on prod:
// Reverb descriptions are full of <p>/<b>/<strong> markup and the web
// renderer, correctly escaping, showed the escaped tags as visible text —
// 54 markers on one detail page). The original payload is retained verbatim
// in the `raw` JSONB column (THI-4574 spec §2); the normalized `description`
// column gets the allow-nothing plain-text projection below.
//
// Deliberately NOT a rich-text sanitizer: the output allows no markup at
// all, so there is no allow-list to maintain and no path for smuggled tags.

const BLOCK_TAGS = /<\/(?:p|div|li|tr|h[1-6]|blockquote)>|<br\s*\/?>/gi;
const ANY_TAG = /<[^>]*>/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f\u007f]/g;
const HORIZONTAL_WS = /[^\S\n]+/g;
const BLANK_RUN = /\n{3,}/g;
const ENTITY = /&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][0-9a-fA-F]+);/g;

function decodeEntity(_match: string, code: string): string {
  switch (code) {
    case "amp":
      return "&";
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "quot":
      return '"';
    case "apos":
      return "'";
    case "nbsp":
      return " ";
  }
  const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
  // Reject control characters, the BOM, out-of-range code points; anything
  // rejected decodes to a space so entity noise never becomes markup.
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff || n === 0x7f || (n <= 0x1f && n !== 0x09 && n !== 0x0a)) return " ";
  try {
    return String.fromCodePoint(n);
  } catch {
    return " ";
  }
}

/** HTML → plain text: source whitespace collapses first (formatting, not
 * content), block/br tags then become the only newline source (THI-4765:
 * keep paragraph breaks), entities decoded, blank runs capped at one empty
 * line. Adjacent block boundaries → one newline; double <br> → one blank
 * line. */
export function plainText(input: unknown): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/\s+/g, " ")
    .replace(BLOCK_TAGS, "\n")
    .replace(ANY_TAG, " ")
    .replace(ENTITY, decodeEntity)
    .replace(CONTROL_CHARS, "")
    .replace(HORIZONTAL_WS, " ")
    .replace(/ +\n/g, "\n")
    .replace(/\n +/g, "\n")
    .replace(BLANK_RUN, "\n\n")
    .trim();
}
