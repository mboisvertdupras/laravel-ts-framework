export type ChannelVisibility = "public" | "private" | "presence";

export interface PresenceMemberInfo {
  readonly id: string | number;
  readonly info?: Record<string, unknown>;
}

export type ChannelAuthorizeResult =
  | boolean
  | { readonly allowed: boolean; readonly id?: string | number; readonly info?: Record<string, unknown> };

export type ChannelAuthorizer<TUser = any> = (
  user: TUser,
  params: Record<string, string>,
) => ChannelAuthorizeResult | Promise<ChannelAuthorizeResult>;

export interface ChannelRule<TUser = any> {
  readonly pattern: string;
  readonly visibility: ChannelVisibility;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
  readonly authorize?: ChannelAuthorizer<TUser>;
}

export interface ChannelAuthorizationDecision {
  readonly allowed: boolean;
  readonly visibility: ChannelVisibility;
  readonly member?: PresenceMemberInfo;
}

function compileChannelPattern(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const escaped = pattern.replace(/\{([a-zA-Z0-9_]+)\}|[.+?^${}()|[\]\\]/g, (match, paramName?: string) => {
    if (paramName) {
      paramNames.push(paramName);
      return "([^.]+)";
    }
    return `\\${match}`;
  });
  return {
    regex: new RegExp(`^${escaped}$`),
    paramNames,
  };
}

export class ChannelRegistry<TUser = any> {
  private readonly rules: ChannelRule<TUser>[] = [];

  public(pattern: string): this {
    const compiled = compileChannelPattern(pattern);
    this.rules.push({ pattern, visibility: "public", ...compiled });
    return this;
  }

  private(pattern: string, authorize: ChannelAuthorizer<TUser>): this {
    const compiled = compileChannelPattern(pattern);
    this.rules.push({ pattern, visibility: "private", ...compiled, authorize });
    return this;
  }

  presence(pattern: string, authorize: ChannelAuthorizer<TUser>): this {
    const compiled = compileChannelPattern(pattern);
    this.rules.push({ pattern, visibility: "presence", ...compiled, authorize });
    return this;
  }

  detectVisibility(channelName: string): ChannelVisibility {
    if (channelName.startsWith("presence-")) return "presence";
    if (channelName.startsWith("private-")) return "private";
    return "public";
  }

  async authorize(channelName: string, user: TUser | null): Promise<ChannelAuthorizationDecision> {
    const visibility = this.detectVisibility(channelName);
    const bareName = channelName.replace(/^(private-|presence-)/, "");

    for (const rule of this.rules) {
      const target = rule.visibility === visibility ? bareName : channelName;
      const match = rule.regex.exec(target) ?? rule.regex.exec(bareName);
      if (!match) continue;

      if (rule.visibility === "public") {
        return { allowed: true, visibility: "public" };
      }

      if (!user) {
        return { allowed: false, visibility: rule.visibility };
      }

      const params: Record<string, string> = {};
      rule.paramNames.forEach((name, idx) => {
        params[name] = match[idx + 1] ?? "";
      });

      const decision = rule.authorize ? await rule.authorize(user, params) : false;
      if (typeof decision === "boolean") {
        if (!decision) return { allowed: false, visibility: rule.visibility };
        const id = (user as { id?: string | number }).id ?? "anonymous";
        return {
          allowed: true,
          visibility: rule.visibility,
          member: rule.visibility === "presence" ? { id, info: user as Record<string, unknown> } : undefined,
        };
      }

      if (!decision.allowed) {
        return { allowed: false, visibility: rule.visibility };
      }

      const id = decision.id ?? (user as { id?: string | number }).id ?? "anonymous";
      return {
        allowed: true,
        visibility: rule.visibility,
        member: rule.visibility === "presence" ? { id, info: decision.info ?? {} } : undefined,
      };
    }

    // Unregistered public channels without prefix default to open; private/presence require explicit rules
    if (visibility === "public") {
      return { allowed: true, visibility: "public" };
    }
    return { allowed: false, visibility };
  }
}

export function defineChannels<TUser = any>(
  configure: (channels: ChannelRegistry<TUser>) => void,
): ChannelRegistry<TUser> {
  const registry = new ChannelRegistry<TUser>();
  configure(registry);
  return registry;
}
