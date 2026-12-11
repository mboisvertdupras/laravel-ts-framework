import type { Clock } from "./clock.js";

export interface FeatureDefinition<TScope = unknown, TValue = boolean> {
  readonly kind: "feature";
  readonly name: string;
  readonly resolve: (ctx: unknown, scope: TScope) => TValue | Promise<TValue>;
}

export function defineFeature<TScope = unknown, TValue = boolean>(config: {
  name: string;
  resolve: (ctx: unknown, scope: TScope) => TValue | Promise<TValue>;
}): FeatureDefinition<TScope, TValue> {
  return {
    kind: "feature",
    name: config.name,
    resolve: config.resolve,
  };
}

export interface FeatureStore {
  get<TValue = unknown>(name: string, scopeKey: string): Promise<{ found: boolean; value?: TValue }>;
  set<TValue = unknown>(name: string, scopeKey: string, value: TValue, updatedAtMs: number): Promise<void>;
  delete(name: string, scopeKey: string): Promise<void>;
  purge(name?: string): Promise<void>;
}

export class MemoryFeatureStore implements FeatureStore {
  private readonly records = new Map<string, string>();

  async get<TValue = unknown>(name: string, scopeKey: string): Promise<{ found: boolean; value?: TValue }> {
    const raw = this.records.get(`${name}::${scopeKey}`);
    if (raw === undefined) return { found: false };
    return { found: true, value: JSON.parse(raw) as TValue };
  }

  async set<TValue = unknown>(name: string, scopeKey: string, value: TValue): Promise<void> {
    this.records.set(`${name}::${scopeKey}`, JSON.stringify(value));
  }

  async delete(name: string, scopeKey: string): Promise<void> {
    this.records.delete(`${name}::${scopeKey}`);
  }

  async purge(name?: string): Promise<void> {
    if (!name) {
      this.records.clear();
      return;
    }
    for (const key of this.records.keys()) {
      if (key.startsWith(`${name}::`)) {
        this.records.delete(key);
      }
    }
  }
}

export function serializeFeatureScope(scope: unknown): string {
  if (scope === undefined || scope === null) return "__global__";
  if (typeof scope === "string" || typeof scope === "number" || typeof scope === "boolean") {
    return `${typeof scope}:${String(scope)}`;
  }
  if (typeof scope === "object" && "id" in scope && (scope as { id?: unknown }).id !== undefined) {
    return `id:${String((scope as { id: unknown }).id)}`;
  }
  return `json:${JSON.stringify(scope)}`;
}

export class FeatureManager {
  private readonly definitions = new Map<string, FeatureDefinition<any, any>>();

  constructor(
    protected readonly store: FeatureStore,
    protected readonly clock: Clock,
    protected readonly getContext: () => unknown,
    initialFeatures: readonly FeatureDefinition<any, any>[] = [],
  ) {
    for (const feature of initialFeatures) {
      this.register(feature);
    }
  }

  register(feature: FeatureDefinition<any, any>): this {
    this.definitions.set(feature.name, feature);
    return this;
  }

  async value<TScope, TValue>(feature: FeatureDefinition<TScope, TValue> | string, scope?: TScope): Promise<TValue> {
    const name = typeof feature === "string" ? feature : feature.name;
    const scopeKey = serializeFeatureScope(scope);
    const cached = await this.store.get<TValue>(name, scopeKey);
    if (cached.found) {
      return cached.value as TValue;
    }

    const def = typeof feature === "string" ? this.definitions.get(feature) : feature;
    if (!def) {
      return false as unknown as TValue;
    }
    const resolved = (await def.resolve(this.getContext(), scope as TScope)) as TValue;
    await this.store.set(name, scopeKey, resolved, this.clock.now().getTime());
    return resolved;
  }

  async active<TScope>(feature: FeatureDefinition<TScope, any> | string, scope?: TScope): Promise<boolean> {
    const val = await this.value(feature, scope);
    return Boolean(val);
  }

  for<TScope>(scope: TScope) {
    return {
      active: (feature: FeatureDefinition<TScope, any> | string) => this.active(feature, scope),
      value: <TValue>(feature: FeatureDefinition<TScope, TValue> | string) => this.value(feature, scope),
      activate: (feature: FeatureDefinition<TScope, any> | string, value: unknown = true) =>
        this.activate(feature, scope, value),
      deactivate: (feature: FeatureDefinition<TScope, any> | string) => this.deactivate(feature, scope),
    };
  }

  async activate<TScope>(
    feature: FeatureDefinition<TScope, any> | string,
    scope?: TScope,
    value: unknown = true,
  ): Promise<void> {
    const name = typeof feature === "string" ? feature : feature.name;
    await this.store.set(name, serializeFeatureScope(scope), value, this.clock.now().getTime());
  }

  async deactivate<TScope>(feature: FeatureDefinition<TScope, any> | string, scope?: TScope): Promise<void> {
    const name = typeof feature === "string" ? feature : feature.name;
    await this.store.set(name, serializeFeatureScope(scope), false, this.clock.now().getTime());
  }

  async purge(feature?: FeatureDefinition<any, any> | string, scope?: unknown): Promise<void> {
    if (feature && scope !== undefined) {
      const name = typeof feature === "string" ? feature : feature.name;
      await this.store.delete(name, serializeFeatureScope(scope));
      return;
    }
    const name = typeof feature === "string" ? feature : feature?.name;
    await this.store.purge(name);
  }
}

export class FakeFeature extends FeatureManager {
  readonly checks: Array<{ name: string; scopeKey: string; result: unknown }> = [];

  constructor(clock: Clock, getContext: () => unknown, initialFeatures: readonly FeatureDefinition<any, any>[] = []) {
    super(new MemoryFeatureStore(), clock, getContext, initialFeatures);
  }

  override async value<TScope, TValue>(
    feature: FeatureDefinition<TScope, TValue> | string,
    scope?: TScope,
  ): Promise<TValue> {
    const result = await super.value(feature, scope);
    const name = typeof feature === "string" ? feature : feature.name;
    this.checks.push({ name, scopeKey: serializeFeatureScope(scope), result });
    return result;
  }

  assertChecked(feature: FeatureDefinition<any, any> | string, scope?: unknown): void {
    const name = typeof feature === "string" ? feature : feature.name;
    const scopeKey = scope !== undefined ? serializeFeatureScope(scope) : undefined;
    const found = this.checks.some(
      (c) => c.name === name && (scopeKey === undefined || c.scopeKey === scopeKey),
    );
    if (!found) {
      throw new Error(`Expected feature [${name}] to have been checked.`);
    }
  }

  async assertActive(feature: FeatureDefinition<any, any> | string, scope?: unknown): Promise<void> {
    const isActive = await super.active(feature, scope);
    if (!isActive) {
      const name = typeof feature === "string" ? feature : feature.name;
      throw new Error(`Expected feature [${name}] to be active.`);
    }
  }

  async assertInactive(feature: FeatureDefinition<any, any> | string, scope?: unknown): Promise<void> {
    const isActive = await super.active(feature, scope);
    if (isActive) {
      const name = typeof feature === "string" ? feature : feature.name;
      throw new Error(`Expected feature [${name}] to be inactive.`);
    }
  }
}
