# OAuth Social Login (`@tamarak/laravel-ts-social`)

Supports OAuth 2.0 + Web Crypto PKCE `S256` + CSRF state validation with zero Node/Bun runtime imports. Built-in providers: `githubProvider`, `googleProvider`, `discordProvider`, plus `defineOAuthProvider`.

```ts
const social = new SocialManager([
  githubProvider({
    clientId: ctx.env.GITHUB_CLIENT_ID,
    clientSecret: ctx.env.GITHUB_CLIENT_SECRET,
    redirectUri: "https://app.example.com/auth/github/callback",
  }),
]);

// Redirect phase:
return social.driver("github").scopes(["read:user"]).redirect(ctx);

// Callback phase:
const socialUser = await social.driver("github").user(ctx);
```

In tests, use `app.fakeHttp()` to stub token/profile responses or `app.fakeSocial()` with `.stubUser(...)`.
