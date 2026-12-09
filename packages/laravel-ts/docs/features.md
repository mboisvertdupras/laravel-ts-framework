# Feature Flags

Define scoped or global feature flags with `defineFeature({ name, resolve })` and register them in `defineApp({ features: [...] })`:

```ts
export const AiSummaryFeature = defineFeature<SafeUser>({
  name: "ai-summary",
  resolve: (_ctx, user) => user.email.endsWith("@admin.laravel.ts"),
});

if (await ctx.features.for(user).active(AiSummaryFeature)) {
  // enabled
}
```

- Persisted via `DatabaseFeatureStore` (`laravel_features`) or `MemoryFeatureStore`.
- Test with `const features = app.fakeFeature()`, `features.activate(...)`, `features.assertChecked(...)`, `features.assertActive(...)`.
