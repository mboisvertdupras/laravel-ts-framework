import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bootApp, SystemClock, type AnyAppDefinition } from "@tamarak/laravel-ts-core";
import type { Migration } from "@tamarak/laravel-ts-db";
import { createHttpApplication } from "@tamarak/laravel-ts-http";
import { runDueScheduledTasks, type Schedule } from "@tamarak/laravel-ts-queue";
import { createBunRuntime, createBunTier2Adapters, runBunSqliteMigrations, serveBun } from "@tamarak/laravel-ts-runtime-bun";
import type { CliContext } from "./commands.js";

const APP_BOOT_COMMANDS = new Set([
  "route:list",
  "migrate",
  "migrate:fresh",
  "db:seed",
  "queue:work",
  "queue:failed",
  "queue:retry",
  "queue:flush",
  "schedule:list",
  "schedule:run",
  "vendor:publish",
  "serve",
  "build",
]);

export interface LoadedCliContext {
  readonly context: CliContext;
  readonly cleanup: () => void;
}

export async function loadAppCliContext(appDir: string, command: string): Promise<LoadedCliContext> {
  if (!APP_BOOT_COMMANDS.has(command)) {
    return { context: { appDir }, cleanup: () => {} };
  }

  const appEntry = path.join(appDir, "src/app.ts");
  if (!existsSync(appEntry)) {
    return { context: { appDir }, cleanup: () => {} };
  }

  const appModule = (await import(pathToFileURL(appEntry).href)) as {
    appConfig?: AnyAppDefinition<any, any, any> & { readonly schema: Record<string, unknown> };
    default?: AnyAppDefinition<any, any, any> & { readonly schema: Record<string, unknown> };
  };
  const appConfig = appModule.appConfig ?? appModule.default;
  if (!appConfig) {
    return { context: { appDir }, cleanup: () => {} };
  }

  if (command === "serve") {
    return {
      context: {
        appDir,
        async serve({ port }) {
          const dbFile = Bun.env.DB_FILE ?? path.join(appDir, "database/database.sqlite");
          if (dbFile !== ":memory:") mkdirSync(path.dirname(dbFile), { recursive: true });
          const running = await serveBun(appConfig, { port, sqliteFilename: dbFile });
          return `Laravel TS listening on http://localhost:${running.server.port}`;
        },
      },
      cleanup: () => {},
    };
  }

  if (command === "build") {
    return {
      context: {
        appDir,
        async build({ target }) {
          const entry =
            target === "worker"
              ? path.join(appDir, "src/entrypoints/worker.ts")
              : path.join(appDir, "src/entrypoints/bun.ts");
          const outdir = path.join(appDir, "dist", target);
          const result = await Bun.build({
            entrypoints: [entry],
            outdir,
            target: target === "worker" ? "browser" : "bun",
          });
          if (!result.success) {
            const msg = result.logs.map((l) => l.message).join("\n");
            throw new Error(`Build failed:\n${msg}`);
          }
          return `Built ${target} bundle (${result.outputs.length} file(s)) -> ${path.relative(appDir, outdir)}`;
        },
      },
      cleanup: () => {},
    };
  }

  const useMemory = command === "route:list" || command === "schedule:list" || command === "vendor:publish";
  const dbFile = useMemory ? ":memory:" : (Bun.env.DB_FILE ?? path.join(appDir, "database/database.sqlite"));
  if (dbFile !== ":memory:") {
    mkdirSync(path.dirname(dbFile), { recursive: true });
  }

  const { sqlite, adapter } = createBunRuntime({
    schema: appConfig.schema,
    sqliteFilename: dbFile,
  });

  if (
    (command === "queue:work" ||
      command === "queue:failed" ||
      command === "queue:retry" ||
      command === "queue:flush" ||
      command === "schedule:run") &&
    appConfig.migrations &&
    appConfig.migrations.length > 0
  ) {
    await runBunSqliteMigrations(sqlite, appConfig.migrations as readonly Migration[]);
  }

  const booted = await bootApp(appConfig, adapter);
  const tier2 = createBunTier2Adapters({
    db: booted.db,
    appKey: booted.appKey,
    clock: new SystemClock(),
    mail: booted.mail,
    getContext: () => booted.createAppContext(),
    jobs: appConfig.jobs,
    listeners: appConfig.listeners,
    workflows: appConfig.workflows,
    features: appConfig.features,
  });
  booted.cache = tier2.cache;
  booted.queue = tier2.queue;
  booted.workflows = tier2.workflows;
  booted.features = tier2.features;
  booted.notifications = tier2.notifications;
  booted.storage = tier2.storage;

  const http = createHttpApplication(booted);
  const schedule = appConfig.schedule as Schedule<any> | undefined;

  const executor = {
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
  };

  const seederEntry = path.join(appDir, "database/seeders/index.ts");
  const seed = existsSync(seederEntry)
    ? async () => {
        const mod = (await import(pathToFileURL(seederEntry).href)) as Record<string, unknown>;
        const fn = (mod.default ?? mod.seedStarterDatabase ?? mod.seed) as
          | ((ctx: unknown) => Promise<void> | void)
          | undefined;
        if (typeof fn === "function") {
          await fn(booted.createAppContext());
        }
      }
    : undefined;

  return {
    context: {
      appDir,
      http,
      migrations: (appConfig.migrations ?? []) as readonly Migration[],
      executor,
      queueDriver: tier2.queue,
      schedule,
      packages: appConfig.packages,
      runSchedule: schedule ? () => runDueScheduledTasks(booted.createAppContext(), schedule) : undefined,
      dropAllTables() {
        const tables = sqlite
          .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>;
        sqlite.run("PRAGMA foreign_keys = OFF");
        for (const t of tables) {
          sqlite.run(`DROP TABLE IF EXISTS "${t.name}"`);
        }
        sqlite.run("PRAGMA foreign_keys = ON");
      },
      seed,
    },
    cleanup() {
      sqlite.close();
    },
  };
}
