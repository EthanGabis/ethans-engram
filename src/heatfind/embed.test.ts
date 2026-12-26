import { expect, test } from "bun:test";
import { embed, ollamaReachable } from "./embed.ts";

const withFetch = async (fn: (...a: any[]) => any, body: () => Promise<void>) => {
  const orig = globalThis.fetch; globalThis.fetch = fn as any;
  try { await body(); } finally { globalThis.fetch = orig; }
};

test("query mode adds the instruct prefix; doc mode does not", async () => {
  let captured: any;
  await withFetch(async (_u: any, o: any) => { captured = JSON.parse(o.body); return { ok: true, json: async () => ({ embeddings: captured.input.map(() => [1, 2, 3]) }) }; }, async () => {
    const q = await embed(["hello"], "query");
    expect(captured.input[0]).toContain("Instruct:");
    expect(captured.input[0]).toContain("hello");
    expect(q).toEqual([[1, 2, 3]]);
    await embed(["world"], "doc");
    expect(captured.input[0]).toBe("world");
  });
});

test("ollamaReachable: true on ok, false on throw", async () => {
  await withFetch(async () => ({ ok: true }), async () => { expect(await ollamaReachable()).toBe(true); });
  await withFetch(async () => { throw new Error("down"); }, async () => { expect(await ollamaReachable()).toBe(false); });
});

test("retries then throws on persistent failure (count honored)", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; throw new Error("boom"); }, async () => {
    await expect(embed(["x"], "doc", { retries: 2, backoffMs: 1 })).rejects.toThrow();
    expect(calls).toBe(2);
  });
});
