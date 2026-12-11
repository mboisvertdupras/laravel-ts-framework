# Full-Text & Semantic Search (`@tamarak/laravel-ts-search`)

Define typed search indexes with `defineSearchIndex({ name, idOf, toSearchable, embed })` and index/query via `ctx.search`:

- `MemorySearchEngine`: full-text scoring, metadata filtering, exact cosine similarity `vectorSearch`, and weighted `hybridSearch`.
- `SqliteFtsSearchEngine`: SQLite FTS5 (`MATCH` + `bm25()`) + stored embeddings over SQLite/D1.
- `FakeSearch` (`app.fakeSearch()`): `assertIndexed`, `assertDeleted`, `assertSearched`, `assertNothingIndexed`.
