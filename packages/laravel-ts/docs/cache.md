# Cache, Atomic Locks & Rate Limiting

Every booted app exposes `ctx.cache` (`CacheStore`) and `ctx.crypt` (`Crypt`), both driven strictly by `ctx.clock`.

```ts
const value = await ctx.cache.remember("posts:count", minutes(5), async () => 42);
await ctx.cache.lock("billing:sync", seconds(30)).get(async () => {
  // exclusive execution window
});
```

- Implementations: `MemoryCacheStore`, `DatabaseCacheStore` (`laravel_cache` + `laravel_cache_locks`), `RedisCacheStore` (`SET NX PX`), `FailoverCacheStore(primary, fallback)`, and `CloudflareKvCacheStore`.
- Symmetric encryption: `ctx.crypt.encrypt(text)` / `decrypt(token)` / `encryptJson(obj)` / `decryptJson(token)` via Web Crypto AES-256-GCM.
