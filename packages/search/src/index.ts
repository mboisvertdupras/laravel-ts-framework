import type {
  SearchDocument,
  SearchEngine,
  SearchHit,
  SearchOptions,
  VectorSearchOptions,
} from "@tamarak/laravel-ts-core";

export interface SearchIndexDefinition<TRecord = any> {
  readonly kind: "search_index";
  readonly name: string;
  readonly idOf: (record: TRecord) => string;
  readonly toSearchable: (record: TRecord) => Record<string, unknown>;
  readonly embed?: (record: TRecord) => readonly number[];
}

export function defineSearchIndex<TRecord>(config: {
  readonly name: string;
  readonly idOf: (record: TRecord) => string | number;
  readonly toSearchable: (record: TRecord) => Record<string, unknown>;
  readonly embed?: (record: TRecord) => readonly number[];
}): SearchIndexDefinition<TRecord> {
  return {
    kind: "search_index",
    name: config.name,
    idOf: (record) => String(config.idOf(record)),
    toSearchable: config.toSearchable,
    embed: config.embed,
  };
}

export function toSearchDocument<TRecord>(
  index: SearchIndexDefinition<TRecord>,
  record: TRecord,
): SearchDocument {
  return {
    id: index.idOf(record),
    content: index.toSearchable(record),
    embedding: index.embed?.(record),
  };
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchesFilter(doc: Record<string, unknown>, filter?: Record<string, unknown>): boolean {
  if (!filter) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (doc[k] !== v) return false;
  }
  return true;
}

function extractText(content: Record<string, unknown>): string {
  return Object.values(content)
    .map((v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)))
    .join(" ");
}

/**
 * Zero-dependency in-memory full-text + exact cosine-similarity vector + hybrid search engine.
 */
export class MemorySearchEngine implements SearchEngine {
  private readonly indexes = new Map<string, Map<string, SearchDocument>>();

  async upsert(index: string, docs: readonly SearchDocument[]): Promise<void> {
    let store = this.indexes.get(index);
    if (!store) {
      store = new Map();
      this.indexes.set(index, store);
    }
    for (const doc of docs) {
      store.set(doc.id, doc);
    }
  }

  async remove(index: string, ids: readonly string[]): Promise<void> {
    const store = this.indexes.get(index);
    if (!store) return;
    for (const id of ids) {
      store.delete(id);
    }
  }

  async search<T = Record<string, unknown>>(
    index: string,
    query: string,
    options: SearchOptions = {},
  ): Promise<SearchHit<T>[]> {
    const store = this.indexes.get(index);
    if (!store) return [];

    const queryTokens = tokenize(query);
    const hits: SearchHit<T>[] = [];

    for (const doc of store.values()) {
      if (!matchesFilter(doc.content, options.filter)) continue;
      if (queryTokens.length === 0) {
        hits.push({ id: doc.id, score: 1, document: doc.content as T });
        continue;
      }

      const fieldTokens = tokenize(extractText(doc.content));
      let score = 0;
      for (const qt of queryTokens) {
        for (const ft of fieldTokens) {
          if (ft === qt) score += 2;
          else if (ft.startsWith(qt)) score += 1;
        }
      }
      if (score > 0) {
        hits.push({ id: doc.id, score, document: doc.content as T });
      }
    }

    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return options.limit ? hits.slice(0, options.limit) : hits;
  }

  async vectorSearch<T = Record<string, unknown>>(
    index: string,
    embedding: readonly number[],
    options: VectorSearchOptions = {},
  ): Promise<SearchHit<T>[]> {
    const store = this.indexes.get(index);
    if (!store) return [];

    const minScore = options.minScore ?? -1;
    const hits: SearchHit<T>[] = [];

    for (const doc of store.values()) {
      if (!doc.embedding) continue;
      if (!matchesFilter(doc.content, options.filter)) continue;
      const score = cosineSimilarity(embedding, doc.embedding);
      if (score >= minScore) {
        hits.push({ id: doc.id, score, document: doc.content as T });
      }
    }

    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return options.limit ? hits.slice(0, options.limit) : hits;
  }

  async hybridSearch<T = Record<string, unknown>>(
    index: string,
    options: {
      readonly query: string;
      readonly embedding: readonly number[];
      readonly limit?: number;
      readonly alpha?: number;
      readonly filter?: Record<string, unknown>;
    },
  ): Promise<SearchHit<T>[]> {
    const alpha = options.alpha ?? 0.5;
    const textHits = await this.search<T>(index, options.query, { filter: options.filter });
    const vectorHits = await this.vectorSearch<T>(index, options.embedding, { filter: options.filter });

    const maxText = textHits[0]?.score || 1;
    const combined = new Map<string, { score: number; document: T }>();

    for (const hit of textHits) {
      combined.set(hit.id, { score: (1 - alpha) * (hit.score / maxText), document: hit.document });
    }
    for (const hit of vectorHits) {
      const prev = combined.get(hit.id);
      const vectorScore = Math.max(0, hit.score) * alpha;
      combined.set(hit.id, {
        score: (prev?.score ?? 0) + vectorScore,
        document: prev?.document ?? hit.document,
      });
    }

    const out: SearchHit<T>[] = [...combined.entries()].map(([id, v]) => ({
      id,
      score: v.score,
      document: v.document,
    }));
    out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return options.limit ? out.slice(0, options.limit) : out;
  }
}

export interface SqliteFtsExecutor {
  run(sql: string, ...params: unknown[]): unknown;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
}

/**
 * Portable SQLite FTS5 SearchEngine adapter (`MATCH` + `bm25()` ranking).
 */
export class SqliteFtsSearchEngine implements SearchEngine {
  private readonly initialized = new Set<string>();

  constructor(private readonly db: SqliteFtsExecutor) {}

  private tableName(index: string): string {
    return `fts_${index.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  }

  private ensureIndex(index: string): string {
    const table = this.tableName(index);
    if (!this.initialized.has(table)) {
      this.db.run(
        `CREATE VIRTUAL TABLE IF NOT EXISTS "${table}" USING fts5(doc_id UNINDEXED, content, payload UNINDEXED)`,
      );
      this.initialized.add(table);
    }
    return table;
  }

  async upsert(index: string, docs: readonly SearchDocument[]): Promise<void> {
    const table = this.ensureIndex(index);
    for (const doc of docs) {
      this.db.run(`DELETE FROM "${table}" WHERE doc_id = ?`, doc.id);
      this.db.run(
        `INSERT INTO "${table}" (doc_id, content, payload) VALUES (?, ?, ?)`,
        doc.id,
        extractText(doc.content),
        JSON.stringify({ content: doc.content, embedding: doc.embedding }),
      );
    }
  }

  async remove(index: string, ids: readonly string[]): Promise<void> {
    const table = this.ensureIndex(index);
    for (const id of ids) {
      this.db.run(`DELETE FROM "${table}" WHERE doc_id = ?`, id);
    }
  }

  async search<T = Record<string, unknown>>(
    index: string,
    query: string,
    options: SearchOptions = {},
  ): Promise<SearchHit<T>[]> {
    const table = this.ensureIndex(index);
    const trimmed = query.trim();
    if (!trimmed) return [];

    const limit = options.limit ?? 50;
    const rows = this.db.all<{ doc_id: string; payload: string; rank: number }>(
      `SELECT doc_id, payload, -bm25("${table}") AS rank FROM "${table}" WHERE "${table}" MATCH ? ORDER BY rank DESC LIMIT ?`,
      trimmed,
      limit,
    );

    const hits: SearchHit<T>[] = [];
    for (const row of rows) {
      const parsed = JSON.parse(row.payload) as { content: T };
      if (!matchesFilter(parsed.content as Record<string, unknown>, options.filter)) continue;
      hits.push({
        id: row.doc_id,
        score: Number(row.rank ?? 0),
        document: parsed.content,
      });
    }
    return hits;
  }

  async vectorSearch<T = Record<string, unknown>>(
    index: string,
    embedding: readonly number[],
    options: VectorSearchOptions = {},
  ): Promise<SearchHit<T>[]> {
    const table = this.ensureIndex(index);
    const rows = this.db.all<{ doc_id: string; payload: string }>(
      `SELECT doc_id, payload FROM "${table}"`,
    );

    const minScore = options.minScore ?? -1;
    const hits: SearchHit<T>[] = [];
    for (const row of rows) {
      const parsed = JSON.parse(row.payload) as { content: T; embedding?: number[] };
      if (!parsed.embedding) continue;
      if (!matchesFilter(parsed.content as Record<string, unknown>, options.filter)) continue;
      const score = cosineSimilarity(embedding, parsed.embedding);
      if (score >= minScore) {
        hits.push({ id: row.doc_id, score, document: parsed.content });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return options.limit ? hits.slice(0, options.limit) : hits;
  }
}

/**
 * Test fake SearchEngine recording indexed docs, deletes, and queries.
 */
export class FakeSearch extends MemorySearchEngine {
  readonly indexed: Array<{ index: string; doc: SearchDocument }> = [];
  readonly deleted: Array<{ index: string; id: string }> = [];
  readonly queries: Array<{ index: string; query: string; kind: "text" | "vector" }> = [];

  override async upsert(index: string, docs: readonly SearchDocument[]): Promise<void> {
    await super.upsert(index, docs);
    for (const doc of docs) {
      this.indexed.push({ index, doc });
    }
  }

  override async remove(index: string, ids: readonly string[]): Promise<void> {
    await super.remove(index, ids);
    for (const id of ids) {
      this.deleted.push({ index, id });
    }
  }

  override async search<T = Record<string, unknown>>(
    index: string,
    query: string,
    options?: SearchOptions,
  ): Promise<SearchHit<T>[]> {
    this.queries.push({ index, query, kind: "text" });
    return super.search(index, query, options);
  }

  override async vectorSearch<T = Record<string, unknown>>(
    index: string,
    embedding: readonly number[],
    options?: VectorSearchOptions,
  ): Promise<SearchHit<T>[]> {
    this.queries.push({ index, query: `[vector:${embedding.length}]`, kind: "vector" });
    return super.vectorSearch(index, embedding, options);
  }

  assertIndexed(index: string, predicate?: (doc: SearchDocument) => boolean): void {
    const ok = this.indexed.some((e) => e.index === index && (!predicate || predicate(e.doc)));
    if (!ok) {
      throw new Error(`Expected document to be indexed in [${index}].`);
    }
  }

  assertDeleted(index: string, id: string): void {
    if (!this.deleted.some((e) => e.index === index && e.id === id)) {
      throw new Error(`Expected document [${id}] to be deleted from [${index}].`);
    }
  }

  assertSearched(index: string, predicate?: (query: string) => boolean): void {
    const ok = this.queries.some((q) => q.index === index && (!predicate || predicate(q.query)));
    if (!ok) {
      throw new Error(`Expected search query against [${index}].`);
    }
  }

  assertNothingIndexed(): void {
    if (this.indexed.length > 0) {
      throw new Error(`Expected no documents indexed, found ${this.indexed.length}.`);
    }
  }
}
