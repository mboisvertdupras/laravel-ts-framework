import { describe, expect, test } from "bun:test";
import { FakeClock, FakeHttp } from "@tamarak/laravel-ts-core";
import { SessionStore } from "@tamarak/laravel-ts-http";
import { FakeSocial, SocialManager, githubProvider, googleProvider } from "../src";

describe("Social: OAuth2 + PKCE S256 & FakeSocial", () => {
  test("builds PKCE redirect URL, validates CSRF state, exchanges code & normalizes GitHub user", async () => {
    const clock = new FakeClock();
    const httpFake = new FakeHttp(clock);
    const session = await SessionStore.fromCookie("test-app-key-minimum-16", undefined);

    httpFake.stub("https://github.com/login/oauth/access_token", (req) => {
      expect(req.body).toContain("code=auth-code-123");
      expect(req.body).toContain("code_verifier=");
      return {
        status: 200,
        body: { access_token: "gho_secret_token" },
      };
    });

    httpFake.stub("https://api.github.com/user", (req) => {
      expect(req.headers.authorization).toBe("Bearer gho_secret_token");
      return {
        status: 200,
        body: {
          id: 9001,
          login: "octocat",
          name: "The Octocat",
          email: "octocat@github.com",
          avatar_url: "https://avatars.example.com/9001.png",
        },
      };
    });

    const social = new SocialManager([
      githubProvider({
        clientId: "gh-client-id",
        clientSecret: "gh-client-secret",
        redirectUri: "https://app.test/auth/github/callback",
      }),
      googleProvider({
        clientId: "google-id",
        clientSecret: "google-secret",
        redirectUri: "https://app.test/auth/google/callback",
      }),
    ]);

    const mockCtx = {
      session,
      http: httpFake.asClient(),
      url: new URL("https://app.test/auth/github/redirect"),
    } as any;

    const redirectInfo = await social.driver("github").scopes(["read:user", "repo"]).redirectUrl(mockCtx);
    const authUrl = new URL(redirectInfo.url);
    expect(authUrl.origin + authUrl.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("read:user repo");
    expect(redirectInfo.codeVerifier).toBeTruthy();

    // State mismatch fails
    await expect(
      social.driver("github").user(mockCtx, { code: "auth-code-123", state: "tampered-state" }),
    ).rejects.toThrow("Invalid OAuth state parameter.");

    // Fresh flow with valid state succeeds
    const validRedirect = await social.driver("github").redirectUrl(mockCtx);
    const user = await social
      .driver("github")
      .user(mockCtx, { code: "auth-code-123", state: validRedirect.state });

    expect(user).toMatchObject({
      provider: "github",
      id: "9001",
      nickname: "octocat",
      name: "The Octocat",
      email: "octocat@github.com",
      token: "gho_secret_token",
    });

    // FakeSocial
    const fake = new FakeSocial();
    fake.stubUser("google", { id: "g-1", email: "ada@gmail.com", name: "Ada" });
    await fake.driver("google").redirect(mockCtx);
    const fakeUser = await fake.driver("google").user(mockCtx);
    expect(fakeUser.email).toBe("ada@gmail.com");
    fake.assertRedirected("google");
    fake.assertFetched("google");
  });
});
