import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { SQL } from "bun";
import { ReverbHub, RuntimeBroadcastBus, type ChannelRegistry } from "@tamarak/laravel-ts-broadcast";
import {
  FeatureManager,
  SystemClock,
  bootApp,
  createProcessResult,
  listenerJobDefinitions,
  type AnyAppDefinition,
  type BootedApp,
  type Clock,
  type Duration,
  type FeatureDefinition,
  type JobDefinition,
  type ListenerDefinition,
  type MailBus,
  type PasswordHasher,
  type ProcessOptions,
  type ProcessResult,
  type ProcessRunner,
  type RuntimeAdapter,
  type StorageDisk,
  type StoragePutOptions,
  type StorageStat,
  type WorkflowDefinition,
} from "@tamarak/laravel-ts-core";
import {
  DatabaseCacheStore,
  DatabaseFeatureStore,
  DatabaseNotificationStore,
  defineMigration,
  runMigrations,
  type Migration,
} from "@tamarak/laravel-ts-db";
import { createHttpApplication } from "@tamarak/laravel-ts-http";
import { RuntimeNotificationBus } from "@tamarak/laravel-ts-notifications";
import { DatabaseQueueDriver } from "@tamarak/laravel-ts-queue";
import { RuntimeStorageManager, createStorageTemporaryUrl } from "@tamarak/laravel-ts-storage";
import { DatabaseWorkflowStore, WorkflowEngineImpl } from "@tamarak/laravel-ts-workflow";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { drizzle as drizzleBunSql, type BunSQLDatabase } from "drizzle-orm/bun-sql";

export class BunPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    return Bun.password.hash(password, { algorithm: "argon2id" });
  }

  async verify(password: string, hashed: string): Promise<boolean> {
    return Bun.password.verify(password, hashed);
  }
}

export function createBunSqliteDb<TSchema extends Record<string, unknown>>(
  filename: string,
  schema: TSchema,
): { sqlite: Database; db: BunSQLiteDatabase<TSchema> } {
  const sqlite = new Database(filename);
  const db = drizzle(sqlite, { schema });
  return { sqlite, db };
}

export function createBunPostgresDb<TSchema extends Record<string, unknown>>(
  connectionString: string,
  schema: TSchema,
): { sqlClient: SQL; db: BunSQLDatabase<TSchema> } {
  const sqlClient = new SQL(connectionString);
  const db = drizzleBunSql(sqlClient, { schema });
  return { sqlClient, db };
}

export async function runBunPostgresMigrations(
  sqlClient: SQL,
  migrations: readonly Migration[],
  nowMs: () => number = () => Date.now(),
): Promise<string[]> {
  return runMigrations(
    {
      async exec(sqlStatement: string) {
        await sqlClient.unsafe(sqlStatement);
      },
      async queryAppliedMigrations() {
        const rows = (await sqlClient.unsafe("SELECT id FROM laravel_migrations")) as Array<{ id: string }>;
        return rows.map((r) => r.id);
      },
      async recordAppliedMigration(id: string, appliedAtMs: number) {
        await sqlClient.unsafe("INSERT INTO laravel_migrations (id, applied_at) VALUES ($1, $2)", [id, appliedAtMs]);
      },
    },
    migrations,
    nowMs,
  );
}

export async function runBunSqliteMigrations(
  sqlite: Database,
  migrations: readonly Migration[],
  nowMs: () => number = () => Date.now(),
): Promise<string[]> {
  return runMigrations(
    {
      exec(sqlStatement: string) {
        sqlite.run(sqlStatement);
      },
      queryAppliedMigrations() {
        const rows = sqlite.query("SELECT id FROM laravel_migrations").all() as Array<{ id: string }>;
        return rows.map((r) => r.id);
      },
      recordAppliedMigration(id: string, appliedAtMs: number) {
        sqlite.query("INSERT INTO laravel_migrations (id, applied_at) VALUES (?, ?)").run(id, appliedAtMs);
      },
    },
    migrations,
    nowMs,
  );
}

/**
 * Local filesystem StorageDisk backed by Bun.file / Bun.write.
 */
export class BunLocalStorageDisk implements StorageDisk {
  constructor(
    public readonly name: string,
    private readonly rootDir: string,
    private readonly appKey: string,
    private readonly clock: Clock,
    private readonly baseUrl?: string,
  ) {}

  private resolveSafePath(relPath: string): string {
    const clean = relPath.replace(/^\/+/, "");
    const resolved = path.resolve(this.rootDir, clean);
    const rootResolved = path.resolve(this.rootDir);
    if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved) {
      throw new Error(`Invalid storage path outside root: ${relPath}`);
    }
    return resolved;
  }

  async put(relPath: string, data: string | Uint8Array): Promise<void> {
    const target = this.resolveSafePath(relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    await Bun.write(target, data);
  }

  async get(relPath: string): Promise<Uint8Array | null> {
    const file = Bun.file(this.resolveSafePath(relPath));
    if (!(await file.exists())) return null;
    return new Uint8Array(await file.arrayBuffer());
  }

  async getText(relPath: string): Promise<string | null> {
    const file = Bun.file(this.resolveSafePath(relPath));
    if (!(await file.exists())) return null;
    return file.text();
  }

  async exists(relPath: string): Promise<boolean> {
    return Bun.file(this.resolveSafePath(relPath)).exists();
  }

  async delete(relPath: string): Promise<boolean> {
    const target = this.resolveSafePath(relPath);
    if (!(await Bun.file(target).exists())) return false;
    rmSync(target, { force: true });
    return true;
  }

  async list(prefix = ""): Promise<string[]> {
    const rootResolved = path.resolve(this.rootDir);
    const out: string[] = [];
    const walk = (dir: string) => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else {
          const rel = path.relative(rootResolved, full).replace(/\\/g, "/");
          if (rel.startsWith(prefix.replace(/^\/+/, ""))) {
            out.push(rel);
          }
        }
      }
    };
    walk(rootResolved);
    return out.sort();
  }

  temporaryUrl(relPath: string, expiresIn: Duration): Promise<string> {
    return createStorageTemporaryUrl(this.appKey, this.clock, this.name, relPath, expiresIn, this.baseUrl);
  }

  async stat(relPath: string): Promise<StorageStat | null> {
    const target = this.resolveSafePath(relPath);
    try {
      const s = statSync(target);
      if (s.isDirectory()) return null;
      return {
        size: s.size,
        lastModified: s.mtime,
      };
    } catch {
      return null;
    }
  }

  async deleteDirectory(dirPath: string): Promise<boolean> {
    const clean = dirPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean) return false;
    const target = this.resolveSafePath(clean);
    const rootResolved = path.resolve(this.rootDir);
    if (target === rootResolved) return false;
    try {
      const s = statSync(target);
      if (!s.isDirectory()) {
        // Leave regular files alone (Go #242).
        return false;
      }
      rmSync(target, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}

export interface BunS3ClientLike {
  file(key: string): {
    exists(): Promise<boolean>;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
    delete(): Promise<void>;
  };
  write(key: string, data: string | Uint8Array, options?: { type?: string }): Promise<number | void>;
}

/**
 * StorageDisk adapter wrapping Bun's native S3Client (`new Bun.S3Client(...)`).
 */
export class BunS3StorageDisk implements StorageDisk {
  constructor(
    public readonly name: string,
    private readonly client: BunS3ClientLike,
    private readonly appKey: string,
    private readonly clock: Clock,
    private readonly baseUrl?: string,
  ) {}

  async put(relPath: string, data: string | Uint8Array, options?: StoragePutOptions): Promise<void> {
    await this.client.write(
      relPath.replace(/^\/+/, ""),
      data,
      options?.contentType ? { type: options.contentType } : undefined,
    );
  }

  async get(relPath: string): Promise<Uint8Array | null> {
    const file = this.client.file(relPath.replace(/^\/+/, ""));
    if (!(await file.exists())) return null;
    return new Uint8Array(await file.arrayBuffer());
  }

  async getText(relPath: string): Promise<string | null> {
    const file = this.client.file(relPath.replace(/^\/+/, ""));
    if (!(await file.exists())) return null;
    return file.text();
  }

  async exists(relPath: string): Promise<boolean> {
    return this.client.file(relPath.replace(/^\/+/, "")).exists();
  }

  async delete(relPath: string): Promise<boolean> {
    const file = this.client.file(relPath.replace(/^\/+/, ""));
    if (!(await file.exists())) return false;
    await file.delete();
    return true;
  }

  async list(): Promise<string[]> {
    return [];
  }

  temporaryUrl(relPath: string, expiresIn: Duration): Promise<string> {
    return createStorageTemporaryUrl(this.appKey, this.clock, this.name, relPath, expiresIn, this.baseUrl);
  }

  async stat(relPath: string): Promise<StorageStat | null> {
    const data = await this.get(relPath);
    if (!data) return null;
    return { size: data.byteLength };
  }
}

export function createBunTier2Adapters(options: {
  readonly db: any;
  readonly appKey: string;
  readonly clock: Clock;
  readonly mail: MailBus;
  readonly getContext: () => unknown;
  readonly jobs?: readonly JobDefinition<any, any>[];
  readonly listeners?: readonly ListenerDefinition<any, any>[];
  readonly workflows?: readonly WorkflowDefinition<any, any, any>[];
  readonly features?: readonly FeatureDefinition<any, any>[];
  readonly storageRoot?: string;
}) {
  const cache = new DatabaseCacheStore(options.db, options.clock);
  const allJobs = [...(options.jobs ?? []), ...listenerJobDefinitions(options.listeners ?? [])];
  const queue = new DatabaseQueueDriver({
    db: options.db,
    clock: options.clock,
    cache,
    jobs: allJobs,
    getContext: (restored) => {
      const base = options.getContext() as Record<string, unknown>;
      return restored ? { ...base, context: restored } : base;
    },
  });
  const workflows = new WorkflowEngineImpl({
    store: new DatabaseWorkflowStore(options.db),
    clock: options.clock,
    getContext: options.getContext,
    workflows: options.workflows ?? [],
  });
  const features = new FeatureManager(
    new DatabaseFeatureStore(options.db),
    options.clock,
    options.getContext,
    options.features ?? [],
  );
  const notifications = new RuntimeNotificationBus(
    options.mail,
    new DatabaseNotificationStore(options.db),
    options.clock,
  );
  const storage = new RuntimeStorageManager("local");
  if (options.storageRoot) {
    storage.register(
      "local",
      new BunLocalStorageDisk("local", options.storageRoot, options.appKey, options.clock),
    );
  }
  return {
    cache,
    queue,
    workflows,
    features,
    notifications,
    storage,
  };
}

/**
 * Child process runner backed by `Bun.spawn`.
 */
export class BunProcessRunner implements ProcessRunner {
  async run(command: string | readonly string[], options: ProcessOptions = {}): Promise<ProcessResult> {
    const argv = typeof command === "string" ? ["sh", "-c", command] : [...command];
    const cmdStr = typeof command === "string" ? command : command.join(" ");

    const proc = Bun.spawn(argv, {
      cwd: options.cwd,
      env: options.env ? { ...Bun.env, ...options.env } : undefined,
      stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : undefined,
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = options.timeout
      ? setTimeout(() => {
          timedOut = true;
          proc.kill();
        }, Math.max(1, options.timeout.milliseconds))
      : null;

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (timer !== null) clearTimeout(timer);

    if (timedOut) {
      throw new Error(`Process "${cmdStr}" timed out after ${options.timeout!.milliseconds}ms.`);
    }

    return createProcessResult({
      command: cmdStr,
      exitCode,
      stdout,
      stderr,
    });
  }
}

export function createBunRuntime<TSchema extends Record<string, unknown>>(options: {
  readonly schema: TSchema;
  readonly sqliteFilename?: string;
  readonly env?: Record<string, unknown>;
}): {
  adapter: RuntimeAdapter<any, BunSQLiteDatabase<TSchema>>;
  sqlite: Database;
} {
  const { sqlite, db } = createBunSqliteDb(options.sqliteFilename ?? ":memory:", options.schema);
  return {
    sqlite,
    adapter: {
      name: "bun",
      env: options.env ?? (Bun.env as Record<string, unknown>),
      db,
      hasher: new BunPasswordHasher(),
      process: new BunProcessRunner(),
    },
  };
}

export async function serveBun<
  TSchema extends Record<string, unknown>,
  TServices,
  TUser = any,
>(
  definition: AnyAppDefinition<any, TServices, TUser> & { readonly schema: TSchema },
  options: {
    readonly port?: number;
    readonly sqliteFilename?: string;
    readonly storageRoot?: string;
    readonly channels?: ChannelRegistry<any>;
    readonly reverbHub?: ReverbHub;
    readonly env?: Record<string, unknown>;
    readonly registerSignalHandlers?: boolean;
    readonly distributedRateLimit?: boolean;
    readonly idleTimeoutSeconds?: number;
  } = {},
) {
  const { sqlite, adapter } = createBunRuntime({
    schema: definition.schema,
    sqliteFilename: options.sqliteFilename,
    env: options.env,
  });

  if (definition.migrations && definition.migrations.length > 0) {
    await runBunSqliteMigrations(sqlite, definition.migrations as readonly Migration[]);
  }

  let bootedRef: BootedApp<any, any, TServices, TUser> | null = null;
  const booted = await bootApp(definition, adapter);
  bootedRef = booted;

  const tier2 = createBunTier2Adapters({
    db: booted.db,
    appKey: booted.appKey,
    clock: new SystemClock(),
    mail: booted.mail,
    getContext: () => bootedRef!.createAppContext(),
    jobs: booted.resolvedJobs,
    listeners: booted.resolvedListeners,
    workflows: definition.workflows,
    features: definition.features,
    storageRoot: options.storageRoot ?? path.join(process.cwd(), "storage/app"),
  });
  booted.cache = tier2.cache;
  booted.queue = tier2.queue;
  booted.workflows = tier2.workflows;
  booted.features = tier2.features;
  booted.notifications = tier2.notifications;
  booted.storage = tier2.storage;
  if (options.distributedRateLimit !== false) {
    booted.rateLimiter.setCacheStore(tier2.cache);
  }

  const reverbHub = options.reverbHub ?? (options.channels ? new ReverbHub(booted.appKey, options.channels) : undefined);
  if (reverbHub) {
    booted.broadcast = new RuntimeBroadcastBus(reverbHub);
  }

  const http = createHttpApplication(booted);
  const envIdle = Number((booted.env as Record<string, unknown>)?.SERVER_IDLE_TIMEOUT ?? 75);
  const idleTimeoutSeconds =
    options.idleTimeoutSeconds ?? (Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : 75);

  const server = Bun.serve<{ socketId?: string }>({
    port: options.port ?? Number(Bun.env.PORT ?? 3000),
    idleTimeout: Math.min(255, Math.max(0, idleTimeoutSeconds)),
    fetch(request, bunServer) {
      const url = new URL(request.url);
      if (reverbHub && url.pathname.startsWith("/app/") && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (bunServer.upgrade(request, { data: {} })) {
          return undefined;
        }
      }
      return http.fetch(request);
    },
    websocket: {
      open(ws) {
        if (!reverbHub) return;
        const connected = reverbHub.connect({
          send: (payload) => ws.send(payload),
          close: (code, reason) => ws.close(code, reason),
        });
        ws.data = { socketId: connected.id };
      },
      message(ws, message) {
        if (!reverbHub || !ws.data?.socketId) return;
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        void reverbHub.handleMessage(ws.data.socketId, text);
      },
      close(ws) {
        if (reverbHub && ws.data?.socketId) {
          reverbHub.disconnect(ws.data.socketId);
        }
      },
    },
  });

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await booted.drainBackground();
    server.stop(true);
    sqlite.close();
  }

  if (options.registerSignalHandlers !== false) {
    const onSignal = () => {
      void stop();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  return {
    server,
    booted,
    http,
    sqlite,
    stop,
  };
}

export { defineMigration };
