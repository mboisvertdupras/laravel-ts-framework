import {
  AuthenticationError,
  randomHex,
  toBase64Url,
  type HttpClient,
} from "@tamarak/laravel-ts-core";
import { redirect, type RedirectResponsePayload, type RequestContext } from "@tamarak/laravel-ts-http";

export interface SocialUser {
  readonly provider: string;
  readonly id: string;
  readonly name: string | null;
  readonly nickname: string | null;
  readonly email: string | null;
  readonly avatar: string | null;
  readonly token: string;
  readonly refreshToken?: string;
  readonly raw: Record<string, unknown>;
}

export interface OAuthProviderConfig {
  readonly name: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly userUrl: string;
  readonly defaultScopes?: readonly string[];
  readonly scopeSeparator?: string;
  readonly pkce?: boolean;
  readonly mapUser: (raw: Record<string, unknown>, token: string, refreshToken?: string) => SocialUser;
}

export function defineOAuthProvider(config: OAuthProviderConfig): OAuthProviderConfig {
  return config;
}

export function githubProvider(config: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly scopes?: readonly string[];
}): OAuthProviderConfig {
  return {
    name: "github",
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: config.redirectUri,
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userUrl: "https://api.github.com/user",
    defaultScopes: config.scopes ?? ["read:user", "user:email"],
    scopeSeparator: " ",
    pkce: true,
    mapUser(raw, token, refreshToken) {
      return {
        provider: "github",
        id: String(raw.id ?? ""),
        name: typeof raw.name === "string" ? raw.name : null,
        nickname: typeof raw.login === "string" ? raw.login : null,
        email: typeof raw.email === "string" ? raw.email : null,
        avatar: typeof raw.avatar_url === "string" ? raw.avatar_url : null,
        token,
        refreshToken,
        raw,
      };
    },
  };
}

export function googleProvider(config: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly scopes?: readonly string[];
}): OAuthProviderConfig {
  return {
    name: "google",
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: config.redirectUri,
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    userUrl: "https://openidconnect.googleapis.com/v1/userinfo",
    defaultScopes: config.scopes ?? ["openid", "profile", "email"],
    scopeSeparator: " ",
    pkce: true,
    mapUser(raw, token, refreshToken) {
      return {
        provider: "google",
        id: String(raw.sub ?? raw.id ?? ""),
        name: typeof raw.name === "string" ? raw.name : null,
        nickname: null,
        email: typeof raw.email === "string" ? raw.email : null,
        avatar: typeof raw.picture === "string" ? raw.picture : null,
        token,
        refreshToken,
        raw,
      };
    },
  };
}

export function discordProvider(config: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly scopes?: readonly string[];
}): OAuthProviderConfig {
  return {
    name: "discord",
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: config.redirectUri,
    authorizeUrl: "https://discord.com/api/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    userUrl: "https://discord.com/api/users/@me",
    defaultScopes: config.scopes ?? ["identify", "email"],
    scopeSeparator: " ",
    pkce: true,
    mapUser(raw, token, refreshToken) {
      return {
        provider: "discord",
        id: String(raw.id ?? ""),
        name: typeof raw.global_name === "string" ? raw.global_name : (typeof raw.username === "string" ? raw.username : null),
        nickname: typeof raw.username === "string" ? raw.username : null,
        email: typeof raw.email === "string" ? raw.email : null,
        avatar: typeof raw.avatar === "string" ? raw.avatar : null,
        token,
        refreshToken,
        raw,
      };
    },
  };
}

const textEncoder = new TextEncoder();

export async function generatePkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const codeVerifier = toBase64Url(verifierBytes);
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(codeVerifier));
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export interface OAuthRedirectResult {
  readonly url: string;
  readonly state: string;
  readonly codeVerifier?: string;
}

export interface SocialDriver {
  scopes(scopes: readonly string[]): SocialDriver;
  stateless(enabled?: boolean): SocialDriver;
  redirectUrl(ctx: RequestContext<any, any, any, any>): Promise<OAuthRedirectResult>;
  redirect(ctx: RequestContext<any, any, any, any>): Promise<RedirectResponsePayload>;
  user(
    ctx: RequestContext<any, any, any, any>,
    params?: { readonly code?: string; readonly state?: string },
  ): Promise<SocialUser>;
}

const SESSION_STATE_PREFIX = "_social_state:";
const SESSION_VERIFIER_PREFIX = "_social_verifier:";

export class SocialManager {
  private readonly providers = new Map<string, OAuthProviderConfig>();

  constructor(providers: readonly OAuthProviderConfig[] = []) {
    for (const p of providers) {
      this.register(p.name, p);
    }
  }

  register(name: string, provider: OAuthProviderConfig): this {
    this.providers.set(name, provider);
    return this;
  }

  driver(name: string): SocialDriver {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new Error(`OAuth provider [${name}] is not registered.`);
    }
    return this.createDriver(provider, [...(provider.defaultScopes ?? [])], false);
  }

  private createDriver(
    provider: OAuthProviderConfig,
    customScopes: readonly string[],
    isStateless: boolean,
  ): SocialDriver {
    const buildNext = (nextScopes: readonly string[], nextStateless: boolean) =>
      this.createDriver(provider, nextScopes, nextStateless);

    return {
      scopes(next) {
        return buildNext(next, isStateless);
      },
      stateless(enabled = true) {
        return buildNext(customScopes, enabled);
      },
      async redirectUrl(ctx) {
        const state = randomHex(16);
        const url = new URL(provider.authorizeUrl);
        url.searchParams.set("client_id", provider.clientId);
        url.searchParams.set("redirect_uri", provider.redirectUri);
        url.searchParams.set("response_type", "code");
        if (customScopes.length > 0) {
          url.searchParams.set("scope", customScopes.join(provider.scopeSeparator ?? " "));
        }
        url.searchParams.set("state", state);

        let codeVerifier: string | undefined;
        if (provider.pkce !== false) {
          const pkce = await generatePkcePair();
          codeVerifier = pkce.codeVerifier;
          url.searchParams.set("code_challenge", pkce.codeChallenge);
          url.searchParams.set("code_challenge_method", "S256");
        }

        if (!isStateless) {
          ctx.session.put(`${SESSION_STATE_PREFIX}${provider.name}`, state);
          if (codeVerifier) {
            ctx.session.put(`${SESSION_VERIFIER_PREFIX}${provider.name}`, codeVerifier);
          }
        }

        return { url: url.toString(), state, codeVerifier };
      },
      async redirect(ctx) {
        const res = await this.redirectUrl(ctx);
        return redirect.to(res.url);
      },
      async user(ctx, overrideParams) {
        const code = overrideParams?.code ?? ctx.url.searchParams.get("code") ?? "";
        const incomingState = overrideParams?.state ?? ctx.url.searchParams.get("state") ?? "";

        if (!code) {
          throw new AuthenticationError("Missing OAuth authorization code.");
        }

        let codeVerifier: string | undefined;
        if (!isStateless) {
          const expectedState = ctx.session.pull<string>(`${SESSION_STATE_PREFIX}${provider.name}`);
          codeVerifier = ctx.session.pull<string>(`${SESSION_VERIFIER_PREFIX}${provider.name}`);
          if (!expectedState || !incomingState || expectedState !== incomingState) {
            throw new AuthenticationError("Invalid OAuth state parameter.");
          }
        }

        const tokenPayload: Record<string, string> = {
          grant_type: "authorization_code",
          client_id: provider.clientId,
          client_secret: provider.clientSecret,
          redirect_uri: provider.redirectUri,
          code,
        };
        if (codeVerifier) {
          tokenPayload.code_verifier = codeVerifier;
        }

        const http: HttpClient = ctx.http;
        const tokenRes = await http
          .acceptJson()
          .asForm()
          .post(provider.tokenUrl, tokenPayload);
        tokenRes.throw();

        const tokenJson = await tokenRes.json<{
          access_token?: string;
          refresh_token?: string;
        }>();
        if (!tokenJson.access_token) {
          throw new AuthenticationError(`OAuth token exchange failed for [${provider.name}].`);
        }

        const userRes = await http
          .acceptJson()
          .withToken(tokenJson.access_token)
          .withHeaders({ "user-agent": "laravel-ts-social" })
          .get(provider.userUrl);
        userRes.throw();

        const rawUser = await userRes.json<Record<string, unknown>>();
        return provider.mapUser(rawUser, tokenJson.access_token, tokenJson.refresh_token);
      },
    };
  }
}

/**
 * In-memory OAuth test fake for Social login flows.
 */
export class FakeSocial {
  private readonly stubbedUsers = new Map<string, SocialUser>();
  readonly redirects: string[] = [];
  readonly fetches: string[] = [];

  stubUser(provider: string, user: Partial<SocialUser> & { readonly id: string }): this {
    this.stubbedUsers.set(provider, {
      provider,
      id: user.id,
      name: user.name ?? "Fake User",
      nickname: user.nickname ?? "fakeuser",
      email: user.email ?? "fake@example.com",
      avatar: user.avatar ?? null,
      token: user.token ?? "fake-oauth-token",
      refreshToken: user.refreshToken,
      raw: user.raw ?? { ...user },
    });
    return this;
  }

  driver(name: string): SocialDriver {
    const stubbedUsers = this.stubbedUsers;
    const redirects = this.redirects;
    const fetches = this.fetches;

    const makeDriver = (): SocialDriver => ({
      scopes() {
        return makeDriver();
      },
      stateless() {
        return makeDriver();
      },
      async redirectUrl() {
        redirects.push(name);
        return {
          url: `https://oauth.fake/${encodeURIComponent(name)}/authorize?state=fake-state`,
          state: "fake-state",
        };
      },
      async redirect() {
        const res = await this.redirectUrl({} as any);
        return redirect.to(res.url);
      },
      async user() {
        fetches.push(name);
        const found = stubbedUsers.get(name);
        if (!found) {
          throw new Error(`No stubbed SocialUser configured for provider [${name}].`);
        }
        return found;
      },
    });
    return makeDriver();
  }

  assertRedirected(provider: string): void {
    if (!this.redirects.includes(provider)) {
      throw new Error(`Expected Social redirect for provider [${provider}].`);
    }
  }

  assertFetched(provider: string): void {
    if (!this.fetches.includes(provider)) {
      throw new Error(`Expected Social user fetch for provider [${provider}].`);
    }
  }
}
