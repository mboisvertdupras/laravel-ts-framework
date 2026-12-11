# Inertia v3 & Vite Plus

`@tamarak/laravel-ts-inertia` implements the full Inertia v3 server protocol using Web Standards only (Workers-compatible):

- `inertia.render("Posts/Show", { post })` enforces `JsonSafe<T>` and enables zero-codegen prop typing via `InferPageProps<typeof show>`.
- `inertia.defer(() => ..., "group")` excludes props from initial visits, emits `deferredProps`, and resolves lazily on partial reloads.
- `inertia.optional(() => ...)` resolves only when explicitly listed in `X-Inertia-Partial-Data`.
- `inertia.always(value)` is always included on partial reloads.
- Mismatched `X-Inertia-Version` on `GET` Inertia visits returns `409 Conflict` with `X-Inertia-Location`.
- History & fragment helpers: `inertia.clearHistory(session)`, `inertia.preserveFragment(session)` (persist until next page render), and `encryptHistory`.
- Local DevTools: `InertiaDevtoolsRecorder` records non-sensitive page metadata when `APP_ENV=local` over loopback (`localhost` / `127.0.0.1`).
  - To reach the app through another host, such as a tunnel or a remote development environment, list it in `INERTIA_DEVTOOLS_HOSTS` (comma-separated, declared in your `env` schema like `APP_ENV`): `INERTIA_DEVTOOLS_HOSTS=*.ngrok.app,dev.example.com`. An entry matches the request host case-insensitively and ignores the port; `*.example.com` matches every subdomain (any depth) of `example.com`, not `example.com` itself. Requests to listed hosts record from any address, still only with `APP_ENV=local` and `devtools: true`.
- Configure Vite Plus dev/manifest tags, history encryption, DevTools, and optional SSR via `inertiaMiddleware({ version, vite, ssr, share, encryptHistory, devtools, devtoolsRecorder })`.
- SSR head & title: with `ssr`, the document has one `<title>`, the server's (`inertiaMiddleware({ title })`). A `<title>` element in the SSR `head` is dropped whatever its `data-inertia` key or case (`<TITLE>`), and every other SSR head element is kept.
