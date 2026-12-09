import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  FakeSearch,
  MemorySearchEngine,
  SqliteFtsSearchEngine,
  cosineSimilarity,
  defineSearchIndex,
  toSearchDocument,
} from "../src";

describe("Search: Full-Text, Vector Cosine Similarity, Hybrid & SQLite FTS5", () => {
  test("MemorySearchEngine ranks full-text, vector, and hybrid queries with metadata filtering", async () => {
    const PostIndex = defineSearchIndex<{ id: number; title: string; body: string; status: string; vec: number[] }>({
      name: "posts",
      idOf: (p) => p.id,
      toSearchable: (p) => ({ title: p.title, body: p.body, status: p.status }),
      embed: (p) => p.vec,
    });

    const engine = new MemorySearchEngine();
    await engine.upsert("posts", [
      toSearchDocument(PostIndex, {
        id: 1,
        title: "Laravel TypeScript Guide",
        body: "Multi-runtime Drizzle and WinterTC HTTP guide",
        status: "published",
        vec: [1, 0, 0],
      }),
      toSearchDocument(PostIndex, {
        id: 2,
        title: "Cloudflare Workers Deploy",
        body: "Edge workers D1 queue and Durable Objects guide",
        status: "draft",
        vec: [0.2, 0.98, 0],
      }),
      toSearchDocument(PostIndex, {
        id: 3,
        title: "Semantic Vector Search",
        body: "Cosine similarity rankings on edge embeddings",
        status: "published",
        vec: [0.9, 0.4, 0],
      }),
    ]);

    const textHits = await engine.search("posts", "WinterTC", { filter: { status: "published" } });
    expect(textHits).toHaveLength(1);
    expect(textHits[0]!.id).toBe("1");

    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1, 5);
    const vecHits = await engine.vectorSearch("posts", [1, 0, 0], {
      filter: { status: "published" },
      minScore: 0.8,
    });
    expect(vecHits.map((h) => h.id)).toEqual(["1", "3"]);

    const hybrid = await engine.hybridSearch("posts", {
      query: "embeddings",
      embedding: [0.9, 0.4, 0],
      filter: { status: "published" },
    });
    expect(hybrid[0]!.id).toBe("3");
  });

  test("SqliteFtsSearchEngine indexes and queries via real SQLite FTS5 + FakeSearch assertions", async () => {
    const sqlite = new Database(":memory:");
    const fts = new SqliteFtsSearchEngine({
      run(sql, ...params) {
        return sqlite.query(sql).run(...(params as any[]));
      },
      all<T>(sql: string, ...params: unknown[]) {
        return sqlite.query(sql).all(...(params as any[])) as T[];
      },
    });

    try {
      await fts.upsert("articles", [
        { id: "a1", content: { title: "Bun SQLite FTS5", tag: "bun" }, embedding: [1, 0] },
        { id: "a2", content: { title: "Postgres Drizzle", tag: "pg" }, embedding: [0, 1] },
      ]);

      const hits = await fts.search("articles", "FTS5");
      expect(hits).toHaveLength(1);
      expect(hits[0]!.id).toBe("a1");

      const vecHits = await fts.vectorSearch("articles", [0, 1], { minScore: 0.9 });
      expect(vecHits.map((h) => h.id)).toEqual(["a2"]);

      await fts.remove("articles", ["a1"]);
      expect(await fts.search("articles", "FTS5")).toHaveLength(0);
    } finally {
      sqlite.close();
    }

    const fake = new FakeSearch();
    fake.assertNothingIndexed();
    await fake.upsert("articles", [{ id: "1", content: { title: "Demo" } }]);
    await fake.search("articles", "Demo");
    await fake.remove("articles", ["1"]);
    fake.assertIndexed("articles");
    fake.assertSearched("articles", (q) => q === "Demo");
    fake.assertDeleted("articles", "1");
  });
});
