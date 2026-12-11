import { ReverbHub, type ChannelRegistry } from "@tamarak/laravel-ts-broadcast";
import {
  ContextStore,
  bootApp,
  listenerJobDefinitions,
  randomHex,
  runJobWithMiddleware,
  type AnyAppDefinition,
  type BootedApp,
  type CacheLock,
  type CacheStore,
  type Clock,
  type Duration,
  type JobDefinition,
  type QueueBatchHandle,
  type QueueBatchOptions,
  type QueueBus,
  type QueueDispatchOptions,
  type QueueStep,
  type RuntimeAdapter,
  type StorageDisk,
  type StoragePutOptions,
  type WaitForSignalResult,
  type WorkflowDefinition,
  type WorkflowRunContext,
} from "@tamarak/laravel-ts-core";
import { createHttpApplication, type HttpApplication } from "@tamarak/laravel-ts-http";
import { runDueScheduledTasks, type Schedule } from "@tamarak/laravel-ts-queue";
import { RuntimeStorageManager, createStorageTemporaryUrl } from "@tamarak/laravel-ts-storage";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";

/**
 * Cloudflare KV CacheStore adapter.
 */
export class CloudflareKvCacheStore implements CacheStore {
  constructor(
    private readonly kv: KVNamespace,
    private readonly clock: Clock,
    private readonly prefix = "laravel_cache:",
  ) {}

  private k(key: string): string {
    return `${this.prefix}${key}`;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const raw = await this.kv.get(this.k(key));
    if (raw === null) return null;
    const envelope = JSON.parse(raw) as { v: T; exp?: number };
    if (envelope.exp !== undefined && this.clock.now().getTime() >= envelope.exp) {
      await this.kv.delete(this.k(key));
      return null;
    }
    return envelope.v;
  }

  async put<T>(key: string, value: T, ttl?: Duration): Promise<void> {
    const exp = ttl ? this.clock.now().getTime() + ttl.milliseconds : undefined;
    const payload = JSON.stringify(exp !== undefined ? { v: value, exp } : { v: value });
    const ttlSeconds = ttl ? Math.max(60, Math.ceil(ttl.milliseconds / 1_000)) : undefined;
    await this.kv.put(this.k(key), payload, ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
  }

  async add<T>(key: string, value: T, ttl?: Duration): Promise<boolean> {
    if (await this.has(key)) return false;
    await this.put(key, value, ttl);
    return true;
  }

  async forever<T>(key: string, value: T): Promise<void> {
    await this.put(key, value);
  }

  async remember<T>(key: string, ttl: Duration | undefined, fn: () => Promise<T> | T): Promise<T> {
    const existing = await this.get<T>(key);
    if (existing !== null) return existing;
    const val = await fn();
    await this.put(key, val, ttl);
    return val;
  }

  async forget(key: string): Promise<boolean> {
    const existed = await this.has(key);
    await this.kv.delete(this.k(key));
    return existed;
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async increment(key: string, by = 1): Promise<number> {
    const cur = (await this.get<number>(key)) ?? 0;
    const next = (typeof cur === "number" ? cur : 0) + by;
    await this.put(key, next);
    return next;
  }

  async decrement(key: string, by = 1): Promise<number> {
    return this.increment(key, -by);
  }

  async flush(): Promise<void> {
    const list = await this.kv.list({ prefix: this.prefix });
    for (const item of list.keys) {
      await this.kv.delete(item.name);
    }
  }

  lock(key: string, ttl: Duration, owner = randomHex(8)): CacheLock {
    const lockKey = `${this.prefix}lock:${key}`;
    const kv = this.kv;
    const clock = this.clock;

    const lockObj: CacheLock = {
      key,
      owner,
      async acquire() {
        const now = clock.now().getTime();
        const existingRaw = await kv.get(lockKey);
        if (existingRaw) {
          const existing = JSON.parse(existingRaw) as { owner: string; exp: number };
          if (existing.exp > now && existing.owner !== owner) {
            return false;
          }
        }
        const ttlSeconds = Math.max(60, Math.ceil(ttl.milliseconds / 1_000));
        await kv.put(
          lockKey,
          JSON.stringify({ owner, exp: now + Math.max(1, ttl.milliseconds) }),
          { expirationTtl: ttlSeconds },
        );
        return true;
      },
      async release() {
        const existingRaw = await kv.get(lockKey);
        if (!existingRaw) return false;
        const existing = JSON.parse(existingRaw) as { owner: string };
        if (existing.owner !== owner) return false;
        await kv.delete(lockKey);
        return true;
      },
      async get<T>(fn: () => Promise<T> | T): Promise<T | null> {
        if (!(await lockObj.acquire())) return null;
        try {
          return await fn();
        } finally {
          await lockObj.release();
        }
      },
      async block<T>(waitMs: number, fn: () => Promise<T> | T): Promise<T> {
        const deadline = Date.now() + Math.max(0, waitMs);
        while (true) {
          if (await lockObj.acquire()) {
            try {
              return await fn();
            } finally {
              await lockObj.release();
            }
          }
          if (Date.now() >= deadline) {
            throw new Error(`Could not acquire KV cache lock [${key}] within ${waitMs}ms.`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
    return lockObj;
  }
}

/**
 * Cloudflare R2 StorageDisk adapter.
 */
export class CloudflareR2StorageDisk implements StorageDisk {
  constructor(
    public readonly name: string,
    private readonly bucket: R2Bucket,
    private readonly appKey: string,
    private readonly clock: Clock,
    private readonly baseUrl?: string,
  ) {}

  async put(path: string, data: string | Uint8Array, options?: StoragePutOptions): Promise<void> {
    await this.bucket.put(path.replace(/^\/+/, ""), data, {
      httpMetadata: options?.contentType ? { contentType: options.contentType } : undefined,
    });
  }

  async get(path: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(path.replace(/^\/+/, ""));
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async getText(path: string): Promise<string | null> {
    const obj = await this.bucket.get(path.replace(/^\/+/, ""));
    if (!obj) return null;
    return obj.text();
  }

  async exists(path: string): Promise<boolean> {
    const head = await this.bucket.head(path.replace(/^\/+/, ""));
    return head !== null;
  }

  async delete(path: string): Promise<boolean> {
    const existed = await this.exists(path);
    await this.bucket.delete(path.replace(/^\/+/, ""));
    return existed;
  }

  async list(prefix?: string): Promise<string[]> {
    const listed = await this.bucket.list({ prefix: prefix?.replace(/^\/+/, "") });
    return listed.objects.map((o) => o.key).sort();
  }

  temporaryUrl(path: string, expiresIn: Duration): Promise<string> {
    return createStorageTemporaryUrl(this.appKey, this.clock, this.name, path, expiresIn, this.baseUrl);
  }
}

export interface CloudflareQueueEnvelope {
  readonly jobName: string;
  readonly payload: unknown;
  readonly chain?: ReadonlyArray<{ readonly jobName: string; readonly payload: unknown }>;
}

/**
 * Cloudflare Queues QueueBus driver dispatching serialized job envelopes onto a CF Queue binding.
 */
export class CloudflareQueueDriver implements QueueBus {
  constructor(private readonly queueBinding: Queue<CloudflareQueueEnvelope>) {}

  async dispatch<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    options: QueueDispatchOptions = {},
  ): Promise<void> {
    await this.queueBinding.send(
      { jobName: job.name, payload },
      options.delay ? { delaySeconds: Math.max(0, Math.floor(options.delay.milliseconds / 1_000)) } : undefined,
    );
  }

  async chain(steps: readonly QueueStep[], options: QueueDispatchOptions = {}): Promise<void> {
    if (steps.length === 0) return;
    const first = steps[0]!;
    const rest = steps.slice(1).map((s) => ({ jobName: s.job.name, payload: s.payload }));
    await this.queueBinding.send(
      { jobName: first.job.name, payload: first.payload, chain: rest },
      options.delay ? { delaySeconds: Math.max(0, Math.floor(options.delay.milliseconds / 1_000)) } : undefined,
    );
  }

  async batch(steps: readonly QueueStep[], options: QueueBatchOptions = {}): Promise<QueueBatchHandle> {
    const batchId = `cf-batch-${randomHex(8)}`;
    for (const step of steps) {
      await this.dispatch(step.job, step.payload, options);
    }
    return { batchId };
  }
}

export interface CloudflareWorkflowStepLike {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string): Promise<void>;
  waitForEvent<T = unknown>(name: string, options: { type: string; timeout?: string }): Promise<{ payload: T }>;
}

/**
 * Bridges a portable `@tamarak/laravel-ts-workflow` WorkflowDefinition onto Cloudflare Workflows `step` primitives.
 */
export function toCloudflareWorkflowAdapter<TInput, TOutput>(
  definition: WorkflowDefinition<TInput, TOutput, any>,
  getAppContext: () => unknown,
  clock: Clock,
) {
  return async (workflowId: string, step: CloudflareWorkflowStepLike, input: TInput): Promise<TOutput> => {
    const runCtx: WorkflowRunContext<any> = {
      workflowId,
      app: getAppContext(),
      clock,
      step: (id, fn) => step.do(id, async () => await fn()),
      do: (id, fn) => step.do(id, async () => await fn()),
      sleep: (id, duration) => step.sleep(id, `${Math.max(1, Math.ceil(duration.milliseconds / 1_000))} seconds`),
      async waitForSignal<TPayload = unknown>(
        id: string,
        signalName: string,
        options?: { readonly timeout?: Duration },
      ): Promise<WaitForSignalResult<TPayload>> {
        try {
          const event = await step.waitForEvent<TPayload>(id, {
            type: signalName,
            ...(options?.timeout
              ? { timeout: `${Math.max(1, Math.ceil(options.timeout.milliseconds / 1_000))} seconds` }
              : {}),
          });
          return { timedOut: false, payload: event.payload };
        } catch {
          return { timedOut: true, payload: undefined };
        }
      },
    };
    return definition.run(runCtx, input);
  };
}

/**
 * Creates a Cloudflare Durable Object class backing real-time Pusher/Reverb WebSocket rooms
 * via `WebSocketPair` + `ReverbHub`, plus a `POST /broadcast` control endpoint.
 */
export function createCloudflareReverbDurableObject(options: {
  readonly appKey: string;
  readonly channels?: ChannelRegistry<any>;
}) {
  const hub = new ReverbHub(options.appKey, options.channels);

  return class CloudflareReverbDurableObject {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        server.accept();

        const connected = hub.connect({
          send: (data) => server.send(data),
          close: (code, reason) => server.close(code, reason),
        });

        server.addEventListener("message", (evt) => {
          const text =
            typeof evt.data === "string"
              ? evt.data
              : new TextDecoder().decode(evt.data as ArrayBuffer);
          void hub.handleMessage(connected.id, text);
        });
        server.addEventListener("close", () => hub.disconnect(connected.id));
        server.addEventListener("error", () => hub.disconnect(connected.id));

        return new Response(null, { status: 101, webSocket: client } as ResponseInit & { webSocket: WebSocket });
      }

      if (request.method === "POST" && url.pathname === "/broadcast") {
        const body = (await request.json()) as {
          channels: string | string[];
          event: string;
          payload: unknown;
          excludeSocketId?: string;
        };
        await hub.broadcast(body.channels, body.event, body.payload, {
          excludeSocketId: body.excludeSocketId,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response("Not Found", { status: 404 });
    }
  };
}

export type CloudflareDatabaseSelection<TEnv, TSchema extends Record<string, unknown>> =
  | { readonly driver: "d1"; readonly binding: D1Database }
  | {
      readonly driver: "hyperdrive";
      readonly binding: Hyperdrive;
      readonly createDb: (connectionString: string, schema: TSchema) => any;
    };

export interface CloudflareWorkerOptions<
  TEnv extends Record<string, unknown>,
  TSchema extends Record<string, unknown>,
> {
  readonly database: (env: TEnv) => CloudflareDatabaseSelection<TEnv, TSchema>;
  readonly kv?: (env: TEnv) => KVNamespace | undefined;
  readonly r2?: (env: TEnv) => R2Bucket | undefined;
  readonly queue?: (env: TEnv) => Queue<CloudflareQueueEnvelope> | undefined;
  readonly onQueueMessage?: (
    message: Message<unknown>,
    app: BootedApp<any, any, any, any>,
    env: TEnv,
    ctx: ExecutionContext,
  ) => Promise<void>;
  readonly onScheduled?: (
    controller: ScheduledController,
    app: BootedApp<any, any, any, any>,
    env: TEnv,
    ctx: ExecutionContext,
  ) => Promise<void>;
}

/**
 * Adapts a portable `defineApp()` definition into a native Cloudflare Workers handler
 * exporting `{ fetch, queue, scheduled }` with zero Hono or Node/Bun runtime imports.
 */
export function toCloudflareWorker<
  TEnv extends Record<string, unknown>,
  TSchema extends Record<string, unknown> = Record<string, unknown>,
  TServices = any,
  TUser = any,
>(
  definition: AnyAppDefinition<any, TServices, TUser> & { readonly schema: TSchema },
  options: CloudflareWorkerOptions<TEnv, TSchema>,
): ExportedHandler<TEnv> {
  async function bootForWorkerEnv(env: TEnv, executionCtx?: ExecutionContext): Promise<{
    booted: BootedApp<any, any, TServices, TUser>;
    http: HttpApplication<any, any, TServices, TUser>;
  }> {
    const dbCfg = options.database(env);
    const db =
      dbCfg.driver === "hyperdrive"
        ? dbCfg.createDb(dbCfg.binding.connectionString, definition.schema)
        : drizzle(dbCfg.binding, { schema: definition.schema });

    const adapter: RuntimeAdapter<any, any> = {
      name: "cloudflare-workers",
      env,
      db,
      scheduleBackground: executionCtx
        ? (promise) => executionCtx.waitUntil(promise)
        : undefined,
    };

    const booted = await bootApp(definition, adapter);

    const kv = options.kv?.(env);
    if (kv) {
      const kvCache = new CloudflareKvCacheStore(kv, booted.clock);
      booted.cache = kvCache;
      booted.rateLimiter.setCacheStore(kvCache);
    }

    const r2 = options.r2?.(env);
    if (r2) {
      const storage = new RuntimeStorageManager("r2");
      storage.register("r2", new CloudflareR2StorageDisk("r2", r2, booted.appKey, booted.clock));
      booted.storage = storage;
    }

    const cfQueue = options.queue?.(env);
    if (cfQueue) {
      booted.queue = new CloudflareQueueDriver(cfQueue);
    }

    const http = createHttpApplication(booted);
    return { booted, http };
  }

  return {
    async fetch(request: Request, env: TEnv, ctx: ExecutionContext): Promise<Response> {
      const { http } = await bootForWorkerEnv(env, ctx);
      return http.fetch(request, {
        scheduleBackground: (promise) => ctx.waitUntil(promise),
      });
    },

    async queue(batch: MessageBatch<unknown>, env: TEnv, ctx: ExecutionContext): Promise<void> {
      const { booted } = await bootForWorkerEnv(env, ctx);
      if (options.onQueueMessage) {
        for (const message of batch.messages) {
          await options.onQueueMessage(message, booted, env, ctx);
        }
        return;
      }

      const jobMap = new Map<string, JobDefinition<any, any>>();
      for (const job of definition.jobs ?? []) jobMap.set(job.name, job);
      for (const lJob of listenerJobDefinitions(definition.listeners ?? [])) jobMap.set(lJob.name, lJob);

      for (const message of batch.messages) {
        const body = message.body as CloudflareQueueEnvelope | undefined;
        if (!body?.jobName) continue;
        const job = jobMap.get(body.jobName);
        if (!job) continue;
        await runJobWithMiddleware(booted.createAppContext(undefined, (p) => ctx.waitUntil(p)), job, body.payload);
        if (body.chain && body.chain.length > 0) {
          const [nextStep, ...rest] = body.chain;
          if (nextStep) {
            const nextJob = jobMap.get(nextStep.jobName);
            if (nextJob && options.queue?.(env)) {
              await options.queue(env)!.send({
                jobName: nextJob.name,
                payload: nextStep.payload,
                chain: rest,
              });
            }
          }
        }
      }
    },

    async scheduled(controller: ScheduledController, env: TEnv, ctx: ExecutionContext): Promise<void> {
      const { booted } = await bootForWorkerEnv(env, ctx);
      if (options.onScheduled) {
        await options.onScheduled(controller, booted, env, ctx);
        return;
      }
      if (definition.schedule) {
        await runDueScheduledTasks(
          booted.createAppContext(undefined, (p) => ctx.waitUntil(p)),
          definition.schedule as Schedule<any>,
        );
      }
    },
  };
}
