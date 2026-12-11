import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  MemoryCacheStore,
  type CacheStore,
} from "./cache.js";
import { SystemClock, type Clock } from "./clock.js";
import { createCrypt, type Crypt } from "./crypt.js";
import { WebCryptoPasswordHasher, type PasswordHasher } from "./crypto.js";
import { FeatureManager, MemoryFeatureStore, type FeatureDefinition } from "./features.js";
import { createHttpClient, type HttpClient } from "./http-client.js";
import { validateWithStandardSchema } from "./input.js";
import {
  ConsoleJsonLogger,
  ContextStore,
  NoopTracer,
  type Logger,
  type Tracer,
} from "./observability.js";
import { GateRegistry, type GateFn } from "./policy.js";
import { UnconfiguredProcessRunner, type ProcessRunner } from "./process.js";
import type { PackageDefinition } from "./packages.js";
import { RateLimiter, type RateLimiterResolver } from "./rate-limiter.js";
import {
  NoopBroadcastBus,
  NoopMailBus,
  NoopNotificationBus,
  RuntimeEventBus,
  SyncQueueBus,
  UnconfiguredSearchEngine,
  UnconfiguredStorageManager,
  UnconfiguredWorkflowEngine,
  type BroadcastBus,
  type EventBus,
  type JobDefinition,
  type ListenerDefinition,
  type MailBus,
  type NotificationBus,
  type QueueBus,
  type SearchEngine,
  type StorageManager,
  type WorkflowDefinition,
  type WorkflowEngine,
} from "./async.js";

export interface AuthConfig<TUserTable = unknown, TUser = any> {
  readonly table: TUserTable;
  readonly loadUserById?: (db: any, id: number | string) => Promise<TUser | null>;
}

export function sessionAuth<TUserTable, TUser = any>(config: AuthConfig<TUserTable, TUser>): AuthConfig<TUserTable, TUser> {
  return config;
}

export interface AppContext<TEnv = any, TDb = any, TServices = any, TUser = any> {
  readonly env: TEnv;
  readonly appKey: string;
  readonly db: TDb;
  readonly services: TServices;
  readonly clock: Clock;
  readonly hasher: PasswordHasher;
  readonly crypt: Crypt;
  readonly cache: CacheStore;
  readonly http: HttpClient;
  readonly queue: QueueBus;
  readonly mail: MailBus;
  readonly notifications: NotificationBus;
  readonly storage: StorageManager;
  readonly workflows: WorkflowEngine;
  readonly features: FeatureManager;
  readonly logger: Logger;
  readonly tracer: Tracer;
  readonly context: ContextStore;
  readonly events: EventBus;
  readonly broadcast: BroadcastBus;
  readonly process: ProcessRunner;
  readonly search: SearchEngine;
  readonly rateLimiter: RateLimiter;
  readonly gates: GateRegistry<TUser>;
  readonly signal: AbortSignal;
  background(task: Promise<unknown> | (() => Promise<unknown>)): void;
  once<T>(key: string, fn: () => Promise<T> | T): Promise<T>;
  readonly authConfig?: AuthConfig<unknown, TUser>;
}

export interface RuntimeAdapter<TEnv = any, TDb = any> {
  readonly name: string;
  readonly env: Record<string, unknown>;
  readonly db: TDb;
  readonly clock?: Clock;
  readonly hasher?: PasswordHasher;
  readonly scheduleBackground?: (promise: Promise<unknown>) => void;
  readonly cache?: CacheStore;
  readonly http?: HttpClient;
  readonly queue?: QueueBus;
  readonly mail?: MailBus;
  readonly notifications?: NotificationBus;
  readonly storage?: StorageManager;
  readonly workflows?: WorkflowEngine;
  readonly features?: FeatureManager;
  readonly logger?: Logger;
  readonly tracer?: Tracer;
  readonly events?: EventBus;
  readonly broadcast?: BroadcastBus;
  readonly process?: ProcessRunner;
  readonly search?: SearchEngine;
}

export interface AppDefinition<
  TEnvSchema extends StandardSchemaV1,
  TSchema,
  TDb,
  TServices,
  TRoutesInput,
  TUser = any,
> {
  readonly env: TEnvSchema;
  readonly schema: TSchema;
  readonly services: (env: StandardSchemaV1.InferOutput<TEnvSchema>, app: { clock: Clock }) => TServices;
  readonly auth?: AuthConfig<unknown, TUser>;
  readonly routes: TRoutesInput;
  readonly middleware?: unknown;
  readonly migrations?: readonly unknown[];
  readonly seeders?: readonly unknown[];
  readonly jobs?: readonly JobDefinition<any, any>[];
  readonly listeners?: readonly ListenerDefinition<any, any>[];
  readonly workflows?: readonly WorkflowDefinition<any, any, any>[];
  readonly features?: readonly FeatureDefinition<any, any>[];
  readonly packages?: readonly PackageDefinition<any, any, any, any>[];
  readonly rateLimiters?: Record<string, RateLimiterResolver<any>>;
  readonly gates?: Record<string, GateFn<TUser, any>>;
  readonly commands?: readonly unknown[];
  readonly schedule?: unknown;
  readonly $AppContext?: AppContext<StandardSchemaV1.InferOutput<TEnvSchema>, TDb, TServices, TUser>;
  readonly $RequestContext?: unknown;
}

export function defineApp<
  TEnvSchema extends StandardSchemaV1,
  TSchema,
  TServices,
  TRoutesInput,
  TDb = any,
  TUser = any,
>(
  config: AppDefinition<TEnvSchema, TSchema, TDb, TServices, TRoutesInput, TUser>,
): AppDefinition<TEnvSchema, TSchema, TDb, TServices, TRoutesInput, TUser> {
  return config;
}

export interface BootedApp<TEnv = any, TDb = any, TServices = any, TUser = any> {
  readonly definition: AppDefinition<any, any, TDb, TServices, any, TUser>;
  readonly env: TEnv;
  readonly appKey: string;
  readonly db: TDb;
  readonly services: TServices;
  readonly clock: Clock;
  readonly hasher: PasswordHasher;
  readonly crypt: Crypt;
  cache: CacheStore;
  http: HttpClient;
  queue: QueueBus;
  mail: MailBus;
  notifications: NotificationBus;
  storage: StorageManager;
  workflows: WorkflowEngine;
  features: FeatureManager;
  logger: Logger;
  tracer: Tracer;
  events: EventBus;
  broadcast: BroadcastBus;
  process: ProcessRunner;
  search: SearchEngine;
  readonly resolvedMigrations: readonly unknown[];
  readonly resolvedJobs: readonly JobDefinition<any, any>[];
  readonly resolvedListeners: readonly ListenerDefinition<any, any>[];
  readonly rateLimiter: RateLimiter;
  readonly gates: GateRegistry<TUser>;
  readonly trackedBackground: Set<Promise<unknown>>;
  createAppContext(
    signal?: AbortSignal,
    scheduleBackground?: (p: Promise<unknown>) => void,
    initialContext?: ContextStore,
  ): AppContext<TEnv, TDb, TServices, TUser>;
  swap<K extends keyof TServices>(key: K, implementation: TServices[K]): void;
  drainBackground(): Promise<void>;
}

export type AnyAppDefinition<TDb = any, TServices = any, TUser = any> = AppDefinition<
  any,
  any,
  TDb,
  TServices,
  any,
  TUser
>;

export async function bootApp<
  TEnvSchema extends StandardSchemaV1,
  TSchema,
  TDb,
  TServices,
  TRoutesInput,
  TUser = any,
>(
  definition: AppDefinition<TEnvSchema, TSchema, TDb, TServices, TRoutesInput, TUser>,
  adapter: RuntimeAdapter<StandardSchemaV1.InferOutput<TEnvSchema>, TDb>,
): Promise<BootedApp<StandardSchemaV1.InferOutput<TEnvSchema>, TDb, TServices, TUser>> {
  const env = await validateWithStandardSchema(definition.env, adapter.env);
  const envRecord = env as Record<string, unknown>;
  const appKey = typeof envRecord.APP_KEY === "string" && envRecord.APP_KEY.length >= 16
    ? envRecord.APP_KEY
    : "laravel-ts-dev-key-32-bytes-minimum";

  const clock = adapter.clock ?? new SystemClock();
  const hasher = adapter.hasher ?? new WebCryptoPasswordHasher();
  const crypt = createCrypt(appKey);
  const services = definition.services(env, { clock });
  const rateLimiter = new RateLimiter(clock, adapter.cache);
  const packages = definition.packages ?? [];
  for (const pkg of packages) {
    if (pkg.rateLimiters) {
      for (const [name, resolver] of Object.entries(pkg.rateLimiters)) {
        rateLimiter.for(name, resolver);
      }
    }
  }
  if (definition.rateLimiters) {
    for (const [name, resolver] of Object.entries(definition.rateLimiters)) {
      rateLimiter.for(name, resolver);
    }
  }

  const gates = new GateRegistry<TUser>();
  for (const pkg of packages) {
    if (pkg.gates) {
      for (const [ability, fn] of Object.entries(pkg.gates)) {
        gates.define(ability, fn);
      }
    }
  }
  if (definition.gates) {
    for (const [ability, fn] of Object.entries(definition.gates)) {
      gates.define(ability, fn);
    }
  }
  const trackedBackground = new Set<Promise<unknown>>();

  const mergedMigrations = [...packages.flatMap((p) => p.migrations ?? []), ...(definition.migrations ?? [])];
  const mergedJobs = [...packages.flatMap((p) => p.jobs ?? []), ...(definition.jobs ?? [])];
  const mergedListeners = [...packages.flatMap((p) => p.listeners ?? []), ...(definition.listeners ?? [])];
  const mergedFeatures = [...packages.flatMap((p) => p.features ?? []), ...(definition.features ?? [])];
  const mergedWorkflows = [...packages.flatMap((p) => p.workflows ?? []), ...(definition.workflows ?? [])];

  const features =
    adapter.features ??
    new FeatureManager(new MemoryFeatureStore(), clock, () => booted.createAppContext(), mergedFeatures);

  if (adapter.features) {
    for (const f of mergedFeatures) {
      adapter.features.register(f);
    }
  }

  const workflows = adapter.workflows ?? new UnconfiguredWorkflowEngine();
  for (const wf of mergedWorkflows) {
    workflows.register(wf);
  }

  const booted: BootedApp<StandardSchemaV1.InferOutput<TEnvSchema>, TDb, TServices, TUser> = {
    definition,
    env,
    appKey,
    db: adapter.db,
    services,
    clock,
    hasher,
    crypt,
    cache: adapter.cache ?? new MemoryCacheStore(clock),
    http: adapter.http ?? createHttpClient({ clock }),
    queue: adapter.queue ?? new SyncQueueBus(() => booted.createAppContext()),
    mail: adapter.mail ?? new NoopMailBus(),
    notifications: adapter.notifications ?? new NoopNotificationBus(),
    storage: adapter.storage ?? new UnconfiguredStorageManager(),
    workflows,
    features,
    logger: adapter.logger ?? new ConsoleJsonLogger(clock),
    tracer: adapter.tracer ?? new NoopTracer(),
    events:
      adapter.events ??
      new RuntimeEventBus(mergedListeners, () => booted.createAppContext(), () => booted.queue),
    broadcast: adapter.broadcast ?? new NoopBroadcastBus(),
    process: adapter.process ?? new UnconfiguredProcessRunner(),
    search: adapter.search ?? new UnconfiguredSearchEngine(),
    resolvedMigrations: mergedMigrations,
    resolvedJobs: mergedJobs,
    resolvedListeners: mergedListeners,
    rateLimiter,
    gates,
    trackedBackground,
    createAppContext(signal?: AbortSignal, scheduleBackground?: (p: Promise<unknown>) => void, initialContext?: ContextStore) {
      const memo = new Map<string, unknown>();
      const effectiveSignal = signal ?? new AbortController().signal;
      const scheduler = scheduleBackground ?? adapter.scheduleBackground;
      const context = initialContext ?? new ContextStore();
      return {
        env,
        appKey,
        db: adapter.db,
        services,
        clock,
        hasher,
        crypt,
        get cache() {
          return booted.cache;
        },
        get http() {
          return booted.http;
        },
        get queue() {
          return booted.queue;
        },
        get mail() {
          return booted.mail;
        },
        get notifications() {
          return booted.notifications;
        },
        get storage() {
          return booted.storage;
        },
        get workflows() {
          return booted.workflows;
        },
        get features() {
          return booted.features;
        },
        get logger() {
          return booted.logger;
        },
        get tracer() {
          return booted.tracer;
        },
        context,
        get events() {
          return booted.events;
        },
        get broadcast() {
          return booted.broadcast;
        },
        get process() {
          return booted.process;
        },
        get search() {
          return booted.search;
        },
        rateLimiter,
        gates,
        signal: effectiveSignal,
        authConfig: definition.auth,
        background(task) {
          const promise = (typeof task === "function" ? task() : task).catch((err) => {
            booted.logger.error("Background task error", {
              error: err instanceof Error ? err.message : String(err),
            });
          });
          if (scheduler) {
            scheduler(promise);
            return;
          }
          trackedBackground.add(promise);
          void promise.finally(() => {
            trackedBackground.delete(promise);
          });
        },
        async once<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
          if (memo.has(key)) {
            return memo.get(key) as T;
          }
          const value = await fn();
          memo.set(key, value);
          return value;
        },
      };
    },
    swap(key, implementation) {
      (services as Record<PropertyKey, unknown>)[key] = implementation;
    },
    async drainBackground() {
      if (trackedBackground.size === 0) return;
      await Promise.allSettled([...trackedBackground]);
    },
  };

  for (const pkg of packages) {
    if (pkg.boot) {
      await pkg.boot(booted);
    }
  }

  return booted;
}
