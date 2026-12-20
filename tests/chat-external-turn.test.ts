// THI-4763 §D5 (PR E1): chatTurn-level behavior of the external search half —
// F2 skip under condition/price filters, F3 key order (results before
// external), degraded read (no external key, turn succeeds), externalItems
// reply selection from our own tool results only, and the system prompt
// carrying static external guidance while never inlining external listing text.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/items.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/items.js")>();
  return { ...actual, searchItems: vi.fn() };
});
vi.mock("../src/external/chat-read.js", () => ({ searchExternalForChat: vi.fn() }));
import { searchItems } from "../src/items.js";
import { searchExternalForChat } from "../src/external/chat-read.js";
import { chatTurn, executeTool } from "../src/chat.js";

const EXTERNAL = {
  id: "aaaaaaaa-1111-4111-8111-111111111111",
  source_id: "ebay",
  title: "Big Muff Fuzz Pedal",
  price_cents: 4500,
  currency: "EUR",
  observed_at: "2026-12-20T10:00:00.000Z",
};

const INTERNAL = { id: "bbbbbbbb-2222-4222-8222-222222222222", title: "Internal Fuzz" };

const searchCall = (args: Record<string, unknown>) => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id: "c1", type: "function", function: { name: "search_items", arguments: JSON.stringify(args) } }],
});

function scriptLlm(script: unknown[], onBody?: (body: { messages: { role: string; content: string }[] }) => void) {
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      onBody?.(body);
      const step = Math.min(calls++, script.length - 1);
      return new Response(JSON.stringify({ choices: [{ message: script[step] }] }), { status: 200 });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(searchItems).mockReset();
  vi.mocked(searchExternalForChat).mockReset();
});

describe("search_items external half (executeTool)", () => {
  it("adds external only for unfiltered q/category searches (F2)", async () => {
    vi.mocked(searchItems).mockResolvedValue([] as never);
    vi.mocked(searchExternalForChat).mockResolvedValue([EXTERNAL]);

    await executeTool("search_items", { q: "fuzz" }, null);
    expect(searchExternalForChat).toHaveBeenCalledTimes(1);

    vi.mocked(searchExternalForChat).mockClear();
    for (const filtered of [
      { q: "fuzz", condition: "good" },
      { q: "fuzz", min_price_cents: 1000 },
      { q: "fuzz", max_price_cents: 9000 },
      { category: "music", condition: "good" },
    ]) {
      await executeTool("search_items", filtered, null);
    }
    expect(searchExternalForChat).not.toHaveBeenCalled();
  });

  it("skips the external read when there is neither q nor category", async () => {
    vi.mocked(searchItems).mockResolvedValue([INTERNAL] as never);
    await executeTool("search_items", { limit: 5 }, null);
    expect(searchExternalForChat).not.toHaveBeenCalled();
  });

  it("serializes results before external so truncation degrades external (F3)", async () => {
    vi.mocked(searchItems).mockResolvedValue([INTERNAL] as never);
    vi.mocked(searchExternalForChat).mockResolvedValue([EXTERNAL]);
    const result = (await executeTool("search_items", { q: "fuzz" }, null)) as Record<string, unknown>;
    expect(Object.keys(result)[0]).toBe("results");
    expect(JSON.stringify(result).startsWith('{"results":')).toBe(true);
    expect(result.external).toEqual([EXTERNAL]);
  });

  it("degrades a failed external read to first-party results (F5)", async () => {
    vi.mocked(searchItems).mockResolvedValue([INTERNAL] as never);
    vi.mocked(searchExternalForChat).mockRejectedValue(new Error("db down"));
    const result = (await executeTool("search_items", { q: "fuzz" }, null)) as Record<string, unknown>;
    expect(result.results).toEqual([INTERNAL]);
    expect(result).not.toHaveProperty("external");
  });
});

describe("chatTurn external items", () => {
  it("returns externalItems when the reply links an external id our tool returned", async () => {
    vi.mocked(searchItems).mockResolvedValue([] as never);
    vi.mocked(searchExternalForChat).mockResolvedValue([EXTERNAL]);
    scriptLlm([
      searchCall({ q: "fuzz" }),
      { role: "assistant", content: `Found one: **Big Muff Fuzz Pedal** — €45 on eBay. [View listing](/external/${EXTERNAL.id})` },
    ]);

    const out = await chatTurn([], "fuzz pedals?", null);

    expect(out.externalItems).toEqual([EXTERNAL.id]);
  });

  it("never returns an external id the model invented", async () => {
    vi.mocked(searchItems).mockResolvedValue([] as never);
    vi.mocked(searchExternalForChat).mockResolvedValue([]);
    scriptLlm([
      searchCall({ q: "fuzz" }),
      { role: "assistant", content: "Nothing. Try /external/cccccccc-3333-4333-8333-333333333333" },
    ]);

    const out = await chatTurn([], "fuzz pedals?", null);

    expect(out).not.toHaveProperty("externalItems");
  });

  it("keeps external listings out of the system prompt (F4) and the prompt carries the static guidance", async () => {
    let system = "";
    vi.mocked(searchItems).mockResolvedValue([] as never);
    vi.mocked(searchExternalForChat).mockResolvedValue([EXTERNAL]);
    scriptLlm(
      [searchCall({ q: "fuzz" }), { role: "assistant", content: `See [View listing](/external/${EXTERNAL.id})` }],
      (body) => {
        const first = body.messages.find((m) => m.role === "system");
        if (first) system = first.content;
      },
    );

    const out = await chatTurn([], "fuzz pedals?", null);

    expect(out.externalItems).toEqual([EXTERNAL.id]);
    // Static guidance present…
    expect(system).toContain("[View listing](/external/");
    expect(system).toContain("Thingery buyer protection and the Thingery order flow do not apply");
    // …but the external listing's own text never enters the prompt.
    expect(system).not.toContain(EXTERNAL.title);
    expect(system).not.toContain(EXTERNAL.id);
  });
});
