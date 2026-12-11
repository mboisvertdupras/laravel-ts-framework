# Upgrade Guide

Each section in the bundled upgrade guide (`packages/laravel-ts/docs/upgrade.md`) covers one release of Laravel for TypeScript and lists the migrations to apply to your application.

Until `1.0`, a new minor version such as `0.3` may introduce breaking API or behavioral changes. Patch releases (e.g. `0.3.1`) never require application migrations.

To upgrade an application, bump `@tamarak/laravel-ts` and the runtime adapter packages in `package.json`, install dependencies, and follow [packages/laravel-ts/docs/upgrade.md](./packages/laravel-ts/docs/upgrade.md).
