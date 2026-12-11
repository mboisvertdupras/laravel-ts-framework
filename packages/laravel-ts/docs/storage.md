# Storage & Outbound HTTP Client

## Storage Disks (`@tamarak/laravel-ts-storage`)
`ctx.storage` provides a multi-disk `StorageManager` supporting `put`, `get`, `getText`, `exists`, `delete`, `list`, and HMAC-signed `temporaryUrl(path, expiresIn)`:
- **Portable / AWS S3 SigV4:** `createAwsS3Client` + `signAwsV4Request` + `S3FetchStorageDisk` (pure Web Crypto SigV4, zero AWS SDK dependency), `MemoryStorageDisk`, `FakeStorage`.
- **Bun (`@tamarak/laravel-ts-runtime-bun`):** `BunLocalStorageDisk`, `BunS3StorageDisk`.
- **Node.js (`@tamarak/laravel-ts-runtime-node`):** `NodeLocalStorageDisk`.
- **Cloudflare (`@tamarak/laravel-ts-runtime-cloudflare`):** `CloudflareR2StorageDisk`.

## Fluent HTTP Client & `FakeHttp`
Use `ctx.http` for outbound calls with timeouts (`AbortController`) and retries:

```ts
const res = await ctx.http
  .baseUrl("https://api.example.com")
  .withToken(ctx.env.API_TOKEN)
  .timeout(seconds(5))
  .retry(2, milliseconds(100))
  .post("/webhooks", { event: "published" });
```
