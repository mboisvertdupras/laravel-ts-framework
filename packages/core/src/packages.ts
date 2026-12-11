import type { BootedApp } from "./app.js";
import type { JobDefinition, ListenerDefinition, WorkflowDefinition } from "./async.js";
import type { FeatureDefinition } from "./features.js";
import type { GateFn } from "./policy.js";
import type { RateLimiterResolver } from "./rate-limiter.js";

export interface PublishableAsset {
  readonly tag: string;
  readonly to: string;
  readonly content: string;
}

export interface PackageRoutesConfig {
  readonly web?: (group: any) => void;
  readonly api?: (group: any) => void;
  readonly channels?: (registry: any) => void;
}

export interface PackageDefinition<TEnv = any, TDb = any, TServices = any, TUser = any> {
  readonly kind: "package";
  readonly name: string;
  readonly version?: string;
  readonly migrations?: readonly unknown[];
  readonly jobs?: readonly JobDefinition<any, any>[];
  readonly listeners?: readonly ListenerDefinition<any, any>[];
  readonly workflows?: readonly WorkflowDefinition<any, any, any>[];
  readonly features?: readonly FeatureDefinition<any, any>[];
  readonly rateLimiters?: Record<string, RateLimiterResolver<any>>;
  readonly gates?: Record<string, GateFn<TUser, any>>;
  readonly routes?: PackageRoutesConfig;
  readonly schedule?: (schedule: any) => void;
  readonly publishables?: readonly PublishableAsset[];
  readonly boot?: (app: BootedApp<TEnv, TDb, TServices, TUser>) => Promise<void> | void;
}

export function definePackage<TEnv = any, TDb = any, TServices = any, TUser = any>(
  config: Omit<PackageDefinition<TEnv, TDb, TServices, TUser>, "kind">,
): PackageDefinition<TEnv, TDb, TServices, TUser> {
  return {
    kind: "package",
    ...config,
  };
}

export function collectPackagePublishables(
  packages: readonly PackageDefinition<any, any, any, any>[],
  filter: { readonly packageName?: string; readonly tag?: string } = {},
): Array<PublishableAsset & { readonly packageName: string }> {
  const out: Array<PublishableAsset & { readonly packageName: string }> = [];
  for (const pkg of packages) {
    if (filter.packageName && pkg.name !== filter.packageName) continue;
    for (const asset of pkg.publishables ?? []) {
      if (filter.tag && asset.tag !== filter.tag) continue;
      out.push({ ...asset, packageName: pkg.name });
    }
  }
  return out;
}
