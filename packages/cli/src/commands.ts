import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { collectPackagePublishables, type PackageDefinition } from "@tamarak/laravel-ts-core";
import type { Migration, RawSqlExecutor } from "@tamarak/laravel-ts-db";
import { runMigrations } from "@tamarak/laravel-ts-db";
import type { HttpApplication } from "@tamarak/laravel-ts-http";
import { runQueueWorker, type DatabaseQueueDriver, type Schedule } from "@tamarak/laravel-ts-queue";
import { runGuardrailsAudit } from "./lint-guardrails.js";

export interface CliContext {
  readonly appDir: string;
  readonly http?: HttpApplication<any, any, any, any>;
  readonly migrations?: readonly Migration[];
  readonly executor?: RawSqlExecutor;
  readonly queueDriver?: DatabaseQueueDriver;
  readonly schedule?: Schedule<any>;
  readonly packages?: readonly PackageDefinition<any, any, any, any>[];
  readonly runSchedule?: () => Promise<string[]>;
  readonly dropAllTables?: () => Promise<void> | void;
  readonly seed?: () => Promise<void> | void;
  readonly serve?: (options: { port: number }) => Promise<string | void> | string | void;
  readonly build?: (options: { target: "bun" | "worker" }) => Promise<string | void> | string | void;
  readonly nowMs?: () => number;
}

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const BUILTIN_COMMANDS: ReadonlyArray<[string, string]> = [
  ["list", "List all available Laravel TS CLI commands"],
  ["new <directory>", "Scaffold a fresh multi-runtime Laravel TS application"],
  ["serve [--port=3000]", "Start the local development HTTP server"],
  ["build [--target=bun|worker]", "Build deployment bundle (Bun single binary or Cloudflare Worker)"],
  ["route:list", "List all registered HTTP routes with methods, names, groups, and middleware"],
  ["migrate", "Run pending forward-only database migrations"],
  ["migrate:fresh", "Drop all tables and re-run all forward-only migrations"],
  ["db:seed", "Run registered database seeders"],
  ["queue:work", "Process pending jobs (--queue=default --once --daemon --sleep=250)"],
  ["queue:failed", "List all failed jobs recorded in laravel_failed_jobs"],
  ["queue:retry <id|all>", "Re-queue one or all failed jobs from laravel_failed_jobs"],
  ["queue:flush", "Delete all failed jobs from laravel_failed_jobs"],
  ["schedule:list", "List all registered scheduled cron tasks"],
  ["schedule:run", "Run all scheduled tasks due at the current clock timestamp"],
  ["vendor:publish", "Publish package assets into the app (--package=X --tag=Y --force)"],
  ["check", "Run LTS001-LTS007 static portability and safety guardrails against src/"],
  ["make:model <Name>", "Scaffold a Drizzle model, Policy, and Factory under src/models/"],
  ["make:migration <name>", "Scaffold a forward-only migration under database/migrations/"],
  ["make:handler <Name>", "Scaffold a resource-oriented HTTP handler under src/http/handlers/"],
  ["make:job <Name>", "Scaffold a queued job under src/jobs/"],
  ["make:workflow <Name>", "Scaffold a durable workflow under src/workflows/"],
  ["make:notification <Name>", "Scaffold a multi-channel notification under src/notifications/"],
  ["make:test <Name>", "Scaffold a feature test under tests/feature/"],
];

function toKebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .toLowerCase();
}

function toPascal(name: string): string {
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

export async function runCli(argv: readonly string[], ctx: CliContext): Promise<CliResult> {
  const command = argv[0] ?? "list";
  const arg = argv[1];

  if (command === "list" || command === "--help" || command === "-h") {
    const lines = ["Laravel TS CLI (v0.1.0)", "", "Available commands:"];
    for (const [cmd, desc] of BUILTIN_COMMANDS) {
      lines.push(`  ${cmd.padEnd(24)} ${desc}`);
    }
    return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  if (command === "serve") {
    const portArg = argv.find((a) => a.startsWith("--port="));
    const port = portArg ? Number(portArg.slice("--port=".length)) : 3000;
    if (!ctx.serve) {
      return { exitCode: 1, stdout: "", stderr: "serve requires a runtime server hook.\n" };
    }
    const msg = await ctx.serve({ port: Number.isFinite(port) ? port : 3000 });
    return { exitCode: 0, stdout: `${msg ?? `Server listening on http://localhost:${port}`}\n`, stderr: "" };
  }

  if (command === "build") {
    const targetArg = argv.find((a) => a.startsWith("--target="));
    const target = targetArg?.slice("--target=".length) === "worker" ? "worker" : "bun";
    if (!ctx.build) {
      return { exitCode: 1, stdout: "", stderr: "build requires a build hook.\n" };
    }
    const msg = await ctx.build({ target });
    return { exitCode: 0, stdout: `${msg ?? `Built ${target} target cleanly.`}\n`, stderr: "" };
  }

  if (command === "route:list") {
    if (!ctx.http) {
      return { exitCode: 1, stdout: "", stderr: "route:list requires a booted HttpApplication.\n" };
    }
    const routes = ctx.http.router.list();
    const header = `${"METHOD".padEnd(8)} ${"PATH".padEnd(28)} ${"NAME".padEnd(24)} ${"GROUP".padEnd(6)} MIDDLEWARE`;
    const rows = routes.map(
      (r) =>
        `${r.method.padEnd(8)} ${r.path.padEnd(28)} ${(r.name ?? "-").padEnd(24)} ${r.group.padEnd(6)} ${r.middleware.join(", ") || "-"}`,
    );
    return { exitCode: 0, stdout: `${[header, "-".repeat(header.length), ...rows].join("\n")}\n`, stderr: "" };
  }

  if (command === "migrate") {
    if (!ctx.executor || !ctx.migrations) {
      return { exitCode: 1, stdout: "", stderr: "migrate requires executor and migrations.\n" };
    }
    const applied = await runMigrations(ctx.executor, ctx.migrations, ctx.nowMs);
    const out =
      applied.length === 0
        ? "Nothing to migrate.\n"
        : `Applied ${applied.length} migration(s):\n${applied.map((id) => `  - ${id}`).join("\n")}\n`;
    return { exitCode: 0, stdout: out, stderr: "" };
  }

  if (command === "migrate:fresh") {
    if (!ctx.executor || !ctx.migrations || !ctx.dropAllTables) {
      return { exitCode: 1, stdout: "", stderr: "migrate:fresh requires dropAllTables, executor, and migrations.\n" };
    }
    await ctx.dropAllTables();
    const applied = await runMigrations(ctx.executor, ctx.migrations, ctx.nowMs);
    return {
      exitCode: 0,
      stdout: `Dropped all tables and applied ${applied.length} migration(s).\n`,
      stderr: "",
    };
  }

  if (command === "db:seed") {
    if (!ctx.seed) {
      return { exitCode: 0, stdout: "No seeders registered.\n", stderr: "" };
    }
    await ctx.seed();
    return { exitCode: 0, stdout: "Database seeding completed.\n", stderr: "" };
  }

  if (command === "new") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel new <directory>\n" };
    const targetDir = path.resolve(ctx.appDir, arg);
    const appName = path.basename(targetDir);
    if (existsSync(targetDir) && !argv.includes("--force")) {
      return { exitCode: 1, stdout: "", stderr: `Target directory "${arg}" already exists (pass --force to overwrite).\n` };
    }
    const files: Record<string, string> = {
      "package.json": JSON.stringify(
        {
          name: toKebab(appName),
          version: "0.1.0",
          private: true,
          type: "module",
          scripts: {
            dev: "bun run src/entrypoints/bun.ts",
            test: "bun test",
            typecheck: "tsc --noEmit",
            laravel: "laravel",
          },
          dependencies: {
            "@tamarak/laravel-ts": "^0.1.0",
            "@tamarak/laravel-ts-core": "^0.1.0",
            "@tamarak/laravel-ts-http": "^0.1.0",
            "@tamarak/laravel-ts-db": "^0.1.0",
            "@tamarak/laravel-ts-runtime-bun": "^0.1.0",
            "@tamarak/laravel-ts-runtime-cloudflare": "^0.1.0",
            "drizzle-orm": "^0.45.0",
            zod: "^4.0.0",
          },
        },
        null,
        2,
      ) + "\n",
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noEmit: true,
          },
          include: ["src/**/*.ts", "tests/**/*.ts"],
        },
        null,
        2,
      ) + "\n",
      "src/routes/web.ts": `import { json, type RouteGroup } from "@tamarak/laravel-ts-http";
import type { RequestContext } from "../app";

export function webRoutes(web: RouteGroup<RequestContext>) {
  web.get("/", (ctx) => json({ app: ctx.env.APP_NAME, ok: true })).name("home");
}
`,
      "src/app.ts": `import { defineApp, type AppContext as BaseAppContext } from "@tamarak/laravel-ts-core";
import type { RequestContext as BaseRequestContext } from "@tamarak/laravel-ts-http";
import { z } from "zod/v4";
import { webRoutes } from "./routes/web";

const envSchema = z.object({
  APP_NAME: z.string().default("${appName}"),
  APP_KEY: z.string().min(16).default("change-this-app-key-32-chars-min!!"),
});

export const appConfig = defineApp({
  env: envSchema,
  schema: {},
  services: () => ({}),
  routes: { web: webRoutes, health: "/up" },
});

export type AppContext = BaseAppContext<z.infer<typeof envSchema>, any, Record<string, never>, any>;
export type RequestContext = BaseRequestContext<z.infer<typeof envSchema>, any, Record<string, never>, any>;
`,
      "src/entrypoints/bun.ts": `import { serveBun } from "@tamarak/laravel-ts-runtime-bun";
import { appConfig } from "../app";

await serveBun(appConfig, { sqliteFilename: "database/database.sqlite" });
`,
      "src/entrypoints/worker.ts": `import { toCloudflareWorker } from "@tamarak/laravel-ts-runtime-cloudflare";
import { appConfig } from "../app";

export interface WorkerEnv extends Record<string, unknown> {
  DB: D1Database;
}

export default toCloudflareWorker<WorkerEnv>(appConfig, {
  database: (env) => ({ driver: "d1", binding: env.DB }),
});
`,
      "tests/feature/health.test.ts": `import { describe, test } from "bun:test";
import { createBunRuntime } from "@tamarak/laravel-ts-runtime-bun";
import { createTestApp } from "@tamarak/laravel-ts-testing";
import { appConfig } from "../../src/app";

describe("Health", () => {
  test("GET /up returns 200 ok", async () => {
    const { sqlite, adapter } = createBunRuntime({ schema: appConfig.schema, sqliteFilename: ":memory:" });
    const app = await createTestApp(appConfig, { adapter, cleanup: () => sqlite.close() });
    try {
      (await app.get("/up")).assertOk().assertJson({ status: "ok" });
    } finally {
      await app.close();
    }
  });
});
`,
      "AGENTS.md": `# ${appName}\n\nMulti-runtime Laravel TypeScript application. Run \`bun run laravel check\` before committing.\n`,
      "CLAUDE.md": "@AGENTS.md\n",
    };

    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(targetDir, relPath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
    return {
      exitCode: 0,
      stdout: `Created Laravel TS application in ${path.relative(ctx.appDir, targetDir) || "."}\n`,
      stderr: "",
    };
  }

  if (command === "queue:work") {
    if (!ctx.queueDriver) {
      return { exitCode: 1, stdout: "", stderr: "queue:work requires a configured DatabaseQueueDriver.\n" };
    }
    const queueArg = argv.find((a) => a.startsWith("--queue="));
    const queueName = queueArg ? queueArg.slice("--queue=".length) : "default";
    const once = argv.includes("--once");
    const daemon = argv.includes("--daemon");
    const sleepArg = argv.find((a) => a.startsWith("--sleep="));
    const sleepMs = sleepArg ? Number(sleepArg.slice("--sleep=".length)) : 250;
    const maxJobsArg = argv.find((a) => a.startsWith("--max-jobs="));
    const maxJobs = once ? 1 : maxJobsArg ? Number(maxJobsArg.slice("--max-jobs=".length)) : (daemon ? undefined : 1_000);

    if (daemon) {
      const controller = new AbortController();
      const onSig = () => controller.abort();
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      const { processed } = await runQueueWorker(ctx.queueDriver, {
        queue: queueName,
        sleepMs: Number.isFinite(sleepMs) ? sleepMs : 250,
        maxJobs,
        signal: controller.signal,
      });
      return { exitCode: 0, stdout: `Worker stopped after processing ${processed} job(s) on "${queueName}".\n`, stderr: "" };
    }

    const processed = once
      ? ((await ctx.queueDriver.workOnce(queueName)) ? 1 : 0)
      : await ctx.queueDriver.workAll(queueName, Number.isFinite(maxJobs ?? 1_000) ? (maxJobs as number) : 1_000);
    return { exitCode: 0, stdout: `Processed ${processed} job(s) on queue "${queueName}".\n`, stderr: "" };
  }

  if (command === "queue:retry") {
    if (!ctx.queueDriver) {
      return { exitCode: 1, stdout: "", stderr: "queue:retry requires a configured DatabaseQueueDriver.\n" };
    }
    if (!arg) {
      return { exitCode: 1, stdout: "", stderr: "Usage: laravel queue:retry <id|all>\n" };
    }
    if (arg === "all") {
      const failed = await ctx.queueDriver.listFailed();
      let retried = 0;
      for (const item of failed) {
        if (await ctx.queueDriver.retryFailed(item.id)) retried++;
      }
      return { exitCode: 0, stdout: `Re-queued ${retried} failed job(s).\n`, stderr: "" };
    }
    const id = Number(arg);
    if (!Number.isInteger(id)) {
      return { exitCode: 1, stdout: "", stderr: `Invalid failed job id "${arg}".\n` };
    }
    const ok = await ctx.queueDriver.retryFailed(id);
    if (!ok) {
      return { exitCode: 1, stdout: "", stderr: `Failed job #${id} not found.\n` };
    }
    return { exitCode: 0, stdout: `Re-queued failed job #${id}.\n`, stderr: "" };
  }

  if (command === "queue:flush") {
    if (!ctx.queueDriver) {
      return { exitCode: 1, stdout: "", stderr: "queue:flush requires a configured DatabaseQueueDriver.\n" };
    }
    await ctx.queueDriver.flushFailed();
    return { exitCode: 0, stdout: "Flushed all failed jobs.\n", stderr: "" };
  }

  if (command === "queue:failed") {
    if (!ctx.queueDriver) {
      return { exitCode: 1, stdout: "", stderr: "queue:failed requires a configured DatabaseQueueDriver.\n" };
    }
    const failed = await ctx.queueDriver.listFailed();
    if (failed.length === 0) {
      return { exitCode: 0, stdout: "No failed jobs found.\n", stderr: "" };
    }
    const header = `${"ID".padEnd(6)} ${"QUEUE".padEnd(14)} ${"FAILED_AT".padEnd(14)} EXCEPTION`;
    const rows = failed.map(
      (f) =>
        `${String(f.id).padEnd(6)} ${f.queue.padEnd(14)} ${String(f.failedAt).padEnd(14)} ${f.exception.split("\n")[0] ?? ""}`,
    );
    return { exitCode: 0, stdout: `${[header, "-".repeat(header.length), ...rows].join("\n")}\n`, stderr: "" };
  }

  if (command === "schedule:list") {
    const entries = ctx.schedule?.entries ?? [];
    if (entries.length === 0) {
      return { exitCode: 0, stdout: "No scheduled tasks registered.\n", stderr: "" };
    }
    const header = `${"ID".padEnd(24)} ${"CRON".padEnd(18)} ${"OVERLAP".padEnd(10)} DESCRIPTION`;
    const rows = entries.map(
      (e) =>
        `${e.id.padEnd(24)} ${e.cronExpression.padEnd(18)} ${(e.preventOverlapping ? "locked" : "allow").padEnd(10)} ${e.description}`,
    );
    return { exitCode: 0, stdout: `${[header, "-".repeat(header.length), ...rows].join("\n")}\n`, stderr: "" };
  }

  if (command === "schedule:run") {
    if (!ctx.runSchedule) {
      return { exitCode: 0, stdout: "No scheduled tasks due.\n", stderr: "" };
    }
    const ran = await ctx.runSchedule();
    if (ran.length === 0) {
      return { exitCode: 0, stdout: "No scheduled tasks due at this time.\n", stderr: "" };
    }
    return { exitCode: 0, stdout: `Ran scheduled task(s): ${ran.join(", ")}\n`, stderr: "" };
  }

  if (command === "vendor:publish") {
    const pkgArg = argv.find((a) => a.startsWith("--package="))?.slice("--package=".length);
    const tagArg = argv.find((a) => a.startsWith("--tag="))?.slice("--tag=".length);
    const force = argv.includes("--force");
    const assets = collectPackagePublishables(ctx.packages ?? [], {
      packageName: pkgArg,
      tag: tagArg,
    });
    if (assets.length === 0) {
      return { exitCode: 0, stdout: "No publishable assets matched.\n", stderr: "" };
    }
    const published: string[] = [];
    const skipped: string[] = [];
    const rootResolved = path.resolve(ctx.appDir);
    for (const asset of assets) {
      const target = path.resolve(ctx.appDir, asset.to);
      if (!target.startsWith(rootResolved + path.sep) && target !== rootResolved) {
        return { exitCode: 1, stdout: "", stderr: `Refusing to publish outside appDir: ${asset.to}\n` };
      }
      if (existsSync(target) && !force) {
        skipped.push(asset.to);
        continue;
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, asset.content);
      published.push(asset.to);
    }
    const lines = [
      ...published.map((p) => `Published: ${p}`),
      ...skipped.map((s) => `Skipped (exists): ${s}`),
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  if (command === "check") {
    const srcDir = path.join(ctx.appDir, "src");
    const violations = runGuardrailsAudit(srcDir);
    if (violations.length === 0) {
      return { exitCode: 0, stdout: "Guardrails check passed (LTS001-LTS007: 0 violations).\n", stderr: "" };
    }
    const lines = violations.map((v) => `${v.rule} ${v.file}:${v.line} — ${v.message}`);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Found ${violations.length} guardrail violation(s):\n${lines.join("\n")}\n`,
    };
  }

  if (command === "make:model") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:model <Name>\n" };
    const pascal = toPascal(arg);
    const slug = toKebab(arg);
    const tableName = slug.endsWith("s") ? slug : `${slug}s`;
    const filePath = path.join(ctx.appDir, "src/models", `${slug}.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { allowIf, definePolicy } from "@tamarak/laravel-ts-core";
import { defineFactory, sqliteTimestamps } from "@tamarak/laravel-ts-db";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { SafeUser } from "./user";

export const ${tableName} = sqliteTable("${tableName}", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  ...sqliteTimestamps(),
});

export type ${pascal} = typeof ${tableName}.$inferSelect;

export const ${pascal}Policy = {
  update: definePolicy<SafeUser, ${pascal}>((_user, _record) => allowIf(true)),
};

export const ${pascal}Factory = defineFactory<typeof ${tableName}, typeof ${tableName}.$inferInsert, ${pascal}>(
  ${tableName},
  (seq, clock) => {
    const now = clock.now();
    return { name: "${pascal} " + seq, createdAt: now, updatedAt: now };
  },
);
`,
    );
    return { exitCode: 0, stdout: `Created model: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  if (command === "make:migration") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:migration <name>\n" };
    const slug = toKebab(arg).replace(/-/g, "_");
    const stamp = new Date(ctx.nowMs ? ctx.nowMs() : Date.now())
      .toISOString()
      .replace(/[-:T.Z]/g, "")
      .slice(0, 14);
    const id = `${stamp}_${slug}`;
    const filePath = path.join(ctx.appDir, "database/migrations", `${id}.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { defineMigration } from "@tamarak/laravel-ts-db";

export const migration = defineMigration({
  id: "${id}",
  async up(ctx) {
    await ctx.exec(\`-- Forward-only SQL DDL here\`);
  },
});
`,
    );
    return { exitCode: 0, stdout: `Created migration: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  if (command === "make:handler") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:handler <Name>\n" };
    const slug = toKebab(arg);
    const filePath = path.join(ctx.appDir, "src/http/handlers", `${slug}.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { json } from "@tamarak/laravel-ts-http";
import type { RequestContext } from "../../app";

export async function index(_ctx: RequestContext) {
  return json({ items: [] });
}
`,
    );
    return { exitCode: 0, stdout: `Created handler: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  if (command === "make:job") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:job <Name>\n" };
    const slug = toKebab(arg);
    const pascal = toPascal(arg);
    const filePath = path.join(ctx.appDir, "src/jobs", `${slug}.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { defineJob, seconds } from "@tamarak/laravel-ts-core";
import type { AppContext } from "../app";

export const ${pascal} = defineJob<{ recordId: number }, AppContext>({
  name: "${pascal}",
  queue: "default",
  tries: 3,
  backoff: seconds(30),
  async handle(ctx, payload) {
    ctx.logger.info("Running ${pascal}", { recordId: payload.recordId });
  },
});
`,
    );
    return { exitCode: 0, stdout: `Created job: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  if (command === "make:workflow") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:workflow <Name>\n" };
    const slug = toKebab(arg);
    const pascal = toPascal(arg);
    const filePath = path.join(ctx.appDir, "src/workflows", `${slug}.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { defineWorkflow } from "@tamarak/laravel-ts-workflow";
import type { AppContext } from "../app";

export const ${pascal} = defineWorkflow<{ id: number }, { done: boolean }, AppContext>({
  name: "${pascal}",
  version: 1,
  async run(run, input) {
    await run.step("process", () => ({ processedId: input.id }));
    return { done: true };
  },
});
`,
    );
    return { exitCode: 0, stdout: `Created workflow: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  if (command === "make:notification") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:notification <Name>\n" };
    const slug = toKebab(arg);
    const pascal = toPascal(arg);
    const filePath = path.join(ctx.appDir, "src/notifications", `${slug}.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { defineNotification } from "@tamarak/laravel-ts-notifications";

export const ${pascal} = defineNotification<{ message: string }>({
  name: "${pascal}",
  via: () => ["mail", "database"],
  toMail(notifiable, payload) {
    return {
      to: notifiable.email ? [notifiable.email] : [],
      subject: "${pascal}",
      html: \`<p>\${payload.message}</p>\`,
    };
  },
  toDatabase(_notifiable, payload) {
    return { message: payload.message };
  },
});
`,
    );
    return { exitCode: 0, stdout: `Created notification: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  if (command === "make:test") {
    if (!arg) return { exitCode: 1, stdout: "", stderr: "Usage: laravel make:test <Name>\n" };
    const slug = toKebab(arg);
    const pascal = toPascal(arg);
    const filePath = path.join(ctx.appDir, "tests/feature", `${slug}.test.ts`);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `import { describe, test } from "bun:test";
import { createStarterTestApp } from "../setup";

describe("${pascal}", () => {
  test("responds cleanly", async () => {
    const app = await createStarterTestApp();
    try {
      (await app.get("/up")).assertOk();
    } finally {
      await app.close();
    }
  });
});
`,
    );
    return { exitCode: 0, stdout: `Created test: ${path.relative(ctx.appDir, filePath)}\n`, stderr: "" };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown command "${command}". Run "laravel list" for available commands.\n`,
  };
}
