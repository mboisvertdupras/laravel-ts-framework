# Package Ecosystem & `vendor:publish`

Packages package up routes, migrations, jobs, listeners, workflows, feature flags, gates, rate limiters, boot hooks, and publishable assets using `definePackage({ ... })` from `@tamarak/laravel-ts-core`.

Register packages in `defineApp({ packages: [MyPackage] })` and publish tagged config/assets into your app with:

```bash
bun run laravel vendor:publish --tag=audit-config --force
```
