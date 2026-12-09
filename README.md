<p align="center"><a href="https://laravel.com" target="_blank"><img src="https://raw.githubusercontent.com/laravel/art/master/logo-lockup/5%20SVG/2%20CMYK/1%20Full%20Color/laravel-logolockup-cmyk-red.svg" width="400" alt="Laravel Logo"></a></p>

## About Laravel for TypeScript

> **Note:** This repository contains the core packages of the **Laravel for TypeScript** framework (`laravel-ts` + `@laravel-ts/*`). To create or explore a starter application, visit the [Laravel for TypeScript starter repository](https://github.com/mboisvertdupras/laravel-ts).

Laravel for TypeScript is a first-principles, multi-runtime TypeScript web framework engineered on Web Standards (**WinterTC**), Drizzle ORM, Standard Schema (Zod v4), and Inertia v3 + React 19:

- **Zero-dependency Web-Standard HTTP router & kernel** (`Request` / `Response`, `crypto.subtle`, `fetch`) — no Hono, no decorator IoC container, no `AsyncLocalStorage` globals.
- **Explicit typed `ctx` propagation** across HTTP handlers, validation (`defineInput`, `defineQuery`), policies (`definePolicy`), queues, workflows, and notifications.
- **Multi-runtime portability (`LTS007`):** All portable packages compile strictly with `"types": []` and run identically across **Bun**, **Cloudflare Workers**, **Node.js**, and **Deno** via thin runtime adapters:

| Runtime | Package | Key Capabilities |
| :--- | :--- | :--- |
| **Bun** | `@laravel-ts/runtime-bun` | `Bun.serve` + Reverb WebSockets, Argon2id, `bun:sqlite` / `Bun.SQL`, `Bun.spawn`, local/S3 storage |
| **Cloudflare Workers** | `@laravel-ts/runtime-cloudflare` | `{ fetch, queue, scheduled }`, D1 / Hyperdrive Postgres, KV cache/rate-limit, R2 storage, Queues, Workflows, Reverb Durable Objects |
| **Node.js** | `@laravel-ts/runtime-node` | `node:http`, `scrypt`, `node:child_process`, `node:fs`, lazy `drizzle-orm/node-postgres` |

## Packages

- Umbrella distribution + offline `docs/`: `laravel-ts`
- Core portable packages: `@laravel-ts/core`, `@laravel-ts/http`, `@laravel-ts/db`, `@laravel-ts/inertia`, `@laravel-ts/queue`, `@laravel-ts/workflow`, `@laravel-ts/storage`, `@laravel-ts/notifications`, `@laravel-ts/broadcast`, `@laravel-ts/social`, `@laravel-ts/search`, `@laravel-ts/testing`
- CLI + `LTS001`–`LTS007` AST guardrails: `@laravel-ts/cli`
- Runtime adapters: `@laravel-ts/runtime-bun`, `@laravel-ts/runtime-cloudflare`, `@laravel-ts/runtime-node`

## Development & Release

```sh
bun install
bun run typecheck
bun test
bun run test:node

# Dry-run topological publish graph and release validation
bun run scripts/release.ts 0.3.0 --dry-run

# Bump versions, verify, commit, tag, and publish packages to npm in topological order
bun run scripts/release.ts 0.3.0 --tag --publish
```

## License

Laravel for TypeScript is open-sourced software licensed under the [MIT license](./LICENSE.md).
