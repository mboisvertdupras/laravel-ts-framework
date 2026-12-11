<p align="center"><a href="https://laravel.com" target="_blank"><img src="https://raw.githubusercontent.com/laravel/art/master/logo-lockup/5%20SVG/2%20CMYK/1%20Full%20Color/laravel-logolockup-cmyk-red.svg" width="400" alt="Laravel Logo"></a></p>

## About Laravel for TypeScript

> **Note:** This repository contains the core packages of the **Laravel for TypeScript** framework (`@tamarak/laravel-ts` + `@tamarak/laravel-ts-*`). To create or explore a starter application, visit the [Laravel for TypeScript starter repository](https://github.com/mboisvertdupras/laravel-ts).

Laravel for TypeScript is a first-principles, multi-runtime TypeScript web framework engineered on Web Standards (**WinterTC**), Drizzle ORM, Standard Schema (Zod v4), and Inertia v3 + React 19:

- **Zero-dependency Web-Standard HTTP router & kernel** (`Request` / `Response`, `crypto.subtle`, `fetch`) — no Hono, no decorator IoC container, no `AsyncLocalStorage` globals.
- **Explicit typed `ctx` propagation** across HTTP handlers, validation (`defineInput`, `defineQuery`), policies (`definePolicy`), queues, workflows, and notifications.
- **Multi-runtime portability (`LTS007`):** All portable packages compile strictly with `"types": []` and run identically across **Bun**, **Cloudflare Workers**, **Node.js**, and **Deno** via thin runtime adapters:

| Runtime | Package | Key Capabilities |
| :--- | :--- | :--- |
| **Bun** | `@tamarak/laravel-ts-runtime-bun` | `Bun.serve` + Reverb WebSockets, Argon2id, `bun:sqlite` / `Bun.SQL`, `Bun.spawn`, local/S3 storage |
| **Cloudflare Workers** | `@tamarak/laravel-ts-runtime-cloudflare` | `{ fetch, queue, scheduled }`, D1 / Hyperdrive Postgres, KV cache/rate-limit, R2 storage, Queues, Workflows, Reverb Durable Objects |
| **Node.js** | `@tamarak/laravel-ts-runtime-node` | `node:http`, `scrypt`, `node:child_process`, `node:fs`, lazy `drizzle-orm/node-postgres` |

## Packages

- Umbrella distribution + offline `docs/`: `@tamarak/laravel-ts`
- Core portable packages: `@tamarak/laravel-ts-core`, `@tamarak/laravel-ts-http`, `@tamarak/laravel-ts-db`, `@tamarak/laravel-ts-inertia`, `@tamarak/laravel-ts-queue`, `@tamarak/laravel-ts-workflow`, `@tamarak/laravel-ts-storage`, `@tamarak/laravel-ts-notifications`, `@tamarak/laravel-ts-broadcast`, `@tamarak/laravel-ts-social`, `@tamarak/laravel-ts-search`, `@tamarak/laravel-ts-testing`
- CLI + `LTS001`–`LTS007` AST guardrails: `@tamarak/laravel-ts-cli`
- Runtime adapters: `@tamarak/laravel-ts-runtime-bun`, `@tamarak/laravel-ts-runtime-cloudflare`, `@tamarak/laravel-ts-runtime-node`

## Development

```sh
bun install
bun run typecheck
bun test
bun run test:node
```

These run from source and never need a build. To check what gets published:

```sh
bun run build          # compile every package to packages/*/dist (JavaScript + .d.ts)
bun run smoke:packed   # pack every package, install the tarballs into throwaway projects, run them on Node, Bun and Workers, typecheck them, run the CLI
```

## Releasing

Releases are cut from `main`. Open **Actions → release → Run workflow** and enter the version (for example `0.4.0`), or run `gh workflow run release.yml --ref main -f version=0.4.0`. Tick `dry_run` (or pass `-f dry_run=true`) to run every step that changes nothing public: no push, tag, GitHub release or npm publish.

The workflow tests the code, installs the packed packages into throwaway Node, Bun, Workers and TypeScript projects (`scripts/smoke-packed.ts`), sets every package to the new version, commits "Update version to vX.Y.Z", tags `vX.Y.Z`, creates the GitHub release from the merged pull requests, publishes `@tamarak/laravel-ts` and every `@tamarak/laravel-ts-*` package to npm in dependency order with provenance, and prepends the release to [CHANGELOG.md](./CHANGELOG.md). If the tag already exists, it publishes that tag instead of bumping. Rerunning a failed release skips versions already on npm. A minor release (`X.Y.0`) needs a `## vX.Y.0` section in the [upgrade guide](./packages/laravel-ts/docs/upgrade.md); patch releases do not.

Laravel splits `laravel/framework` into `illuminate/*` repositories only because Packagist maps one package to one git repository. npm publishes each directory under `packages/` directly, so this repository is not split. `scripts/release.ts` does the version, build, pack and publish work and can be run locally (`bun run scripts/release.ts 0.4.0 --dry-run --publish`).

In the repository every package's `exports` point at `src/*.ts`, so Bun, the workspace and a locally linked starter run from source. Node refuses to load `.ts` files from `node_modules`, so `scripts/release.ts` compiles each package with `tsc` to `dist/` (JavaScript and `.d.ts`) and packs a manifest whose `exports`, `bin` and `files` point there. The repository manifests are restored afterwards, and `src/` is not published. Relative imports in `src/` end in `.js` because Node ESM cannot resolve extensionless specifiers; the build uses `module: nodenext`, so an extensionless import fails it.

### Publishing to npm

npm authentication uses [trusted publishing](https://docs.npmjs.com/trusted-publishers): each package must list this repository and `release.yml` as its trusted publisher. A package name that has never been published cannot have one yet, so the first version of each name needs a token (or a local publish). First publish of the `@tamarak` packages:

1. Own the `tamarak` organization on npm (the scope is the organization name) and make the publishing account a member that can publish.
2. Publish `0.4.0` once with an npm automation or granular token that can bypass 2FA, stored as the `NPM_TOKEN` repository secret (the release workflow uses it when it is set), or run `bun run scripts/release.ts 0.4.0 --publish --skip-git` locally after `npm login`.
3. Register this repository's `release.yml` as the trusted publisher of every package, with an account that owns them:

   ```sh
   for pkg in \
     @tamarak/laravel-ts \
     @tamarak/laravel-ts-core \
     @tamarak/laravel-ts-db \
     @tamarak/laravel-ts-inertia \
     @tamarak/laravel-ts-notifications \
     @tamarak/laravel-ts-search \
     @tamarak/laravel-ts-storage \
     @tamarak/laravel-ts-http \
     @tamarak/laravel-ts-queue \
     @tamarak/laravel-ts-workflow \
     @tamarak/laravel-ts-broadcast \
     @tamarak/laravel-ts-social \
     @tamarak/laravel-ts-testing \
     @tamarak/laravel-ts-runtime-bun \
     @tamarak/laravel-ts-runtime-cloudflare \
     @tamarak/laravel-ts-runtime-node \
     @tamarak/laravel-ts-cli; do
     npm trust github "$pkg" --repo mboisvertdupras/laravel-ts-framework --file release.yml --allow-publish
   done
   ```

4. Delete the `NPM_TOKEN` secret. Later releases authenticate through OIDC and publish with provenance.

## License

Laravel for TypeScript is open-sourced software licensed under the [MIT license](./LICENSE.md).
