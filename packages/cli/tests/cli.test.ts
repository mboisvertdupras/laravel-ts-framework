import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineJob, definePackage, FakeClock } from "@tamarak/laravel-ts-core";
import { defineMigration, laravelSqliteTables } from "@tamarak/laravel-ts-db";
import { DatabaseQueueDriver, defineSchedule, runDueScheduledTasks } from "@tamarak/laravel-ts-queue";
import { createBunSqliteDb } from "@tamarak/laravel-ts-runtime-bun";
import { checkGuardrailsInSource, runCli } from "../src";

describe("Suite 10: CLI Commands & LTS001-LTS007 Guardrails", () => {
  test("list and make:* commands scaffold idiomatic files cleanly", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "laravel-ts-cli-"));
    try {
      const listRes = await runCli(["list"], { appDir: tmpDir });
      expect(listRes.exitCode).toBe(0);
      expect(listRes.stdout).toContain("route:list");
      expect(listRes.stdout).toContain("migrate:fresh");
      expect(listRes.stdout).toContain("check");

      const modelRes = await runCli(["make:model", "Invoice"], { appDir: tmpDir });
      expect(modelRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/models/invoice.ts"))).toBe(true);

      const migRes = await runCli(["make:migration", "create_invoices"], {
        appDir: tmpDir,
        nowMs: () => Date.UTC(2026, 11, 7, 12, 0, 0),
      });
      expect(migRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "database/migrations/20261207120000_create_invoices.ts"))).toBe(true);

      const handlerRes = await runCli(["make:handler", "Invoices"], { appDir: tmpDir });
      expect(handlerRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/http/handlers/invoices.ts"))).toBe(true);

      const testRes = await runCli(["make:test", "Invoices"], { appDir: tmpDir });
      expect(testRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "tests/feature/invoices.test.ts"))).toBe(true);

      const jobRes = await runCli(["make:job", "SyncBilling"], { appDir: tmpDir });
      expect(jobRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/jobs/sync-billing.ts"))).toBe(true);

      const wfRes = await runCli(["make:workflow", "OrderFlow"], { appDir: tmpDir });
      expect(wfRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/workflows/order-flow.ts"))).toBe(true);

      const notifRes = await runCli(["make:notification", "InvoicePaid"], { appDir: tmpDir });
      expect(notifRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/notifications/invoice-paid.ts"))).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("migrate and migrate:fresh run idempotently", async () => {
    const sqlite = new Database(":memory:");
    const migs = [
      defineMigration({
        id: "2026_01_01_create_items",
        up(ctx) {
          ctx.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
        },
      }),
    ];
    const executor = {
      exec(s: string) {
        sqlite.run(s);
      },
      queryAppliedMigrations() {
        return (sqlite.query("SELECT id FROM laravel_migrations").all() as Array<{ id: string }>).map((r) => r.id);
      },
      recordAppliedMigration(id: string, appliedAtMs: number) {
        sqlite.query("INSERT INTO laravel_migrations (id, applied_at) VALUES (?, ?)").run(id, appliedAtMs);
      },
    };

    try {
      const first = await runCli(["migrate"], { appDir: ".", migrations: migs, executor });
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain("Applied 1 migration(s)");

      const second = await runCli(["migrate"], { appDir: ".", migrations: migs, executor });
      expect(second.exitCode).toBe(0);
      expect(second.stdout).toContain("Nothing to migrate.");

      const fresh = await runCli(["migrate:fresh"], {
        appDir: ".",
        migrations: migs,
        executor,
        dropAllTables() {
          sqlite.run("DROP TABLE IF EXISTS items");
          sqlite.run("DROP TABLE IF EXISTS laravel_migrations");
        },
      });
      expect(fresh.exitCode).toBe(0);
      expect(fresh.stdout).toContain("Dropped all tables and applied 1 migration(s)");

      let seeded = false;
      const seedRes = await runCli(["db:seed"], {
        appDir: ".",
        seed() {
          seeded = true;
        },
      });
      expect(seedRes.exitCode).toBe(0);
      expect(seeded).toBe(true);

      const serveRes = await runCli(["serve", "--port=4123"], {
        appDir: ".",
        serve({ port }) {
          return `Listening on ${port}`;
        },
      });
      expect(serveRes.exitCode).toBe(0);
      expect(serveRes.stdout).toContain("Listening on 4123");

      const buildRes = await runCli(["build", "--target=worker"], {
        appDir: ".",
        build({ target }) {
          return `Built target=${target}`;
        },
      });
      expect(buildRes.exitCode).toBe(0);
      expect(buildRes.stdout).toContain("Built target=worker");
    } finally {
      sqlite.close();
    }
  });

  test("guardrails scanner detects LTS001 through LTS007 violations and ignores entrypoints", () => {
    const badHandler = `
      import { Database } from "bun:sqlite";
      export const BadInput = defineInput({ schema: z.object({ a: z.string() }) });
      export async function store(ctx) {
        const now = Date.now();
        const key = process.env.SECRET;
        const body = await ctx.request.json();
        return json({ passwordHash: "leak", now, key, body });
      }
    `;
    const violations = checkGuardrailsInSource("http/handlers/bad.ts", badHandler);
    const rulesFound = new Set(violations.map((v) => v.rule));
    expect(rulesFound.has("LTS001")).toBe(true);
    expect(rulesFound.has("LTS002")).toBe(true);
    expect(rulesFound.has("LTS003")).toBe(true);
    expect(rulesFound.has("LTS004")).toBe(true);
    expect(rulesFound.has("LTS005")).toBe(true);
    expect(rulesFound.has("LTS007")).toBe(true);

    const badMoney = `export const orders = sqliteTable("orders", { price: real("price") });`;
    const moneyViolations = checkGuardrailsInSource("models/order.ts", badMoney);
    expect(moneyViolations.some((v) => v.rule === "LTS006")).toBe(true);

    // Entrypoints are explicitly allowed to import runtime-specific APIs
    const entrypoint = `import { Database } from "bun:sqlite"; export const x = Bun.env.PORT;`;
    expect(checkGuardrailsInSource("entrypoints/bun.ts", entrypoint)).toEqual([]);
  });

  test("queue:work, queue:failed, schedule:list, and schedule:run execute cleanly", async () => {
    const { sqlite, db } = createBunSqliteDb(":memory:", laravelSqliteTables());
    sqlite.run(`
      CREATE TABLE laravel_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, reserved_at INTEGER, available_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE laravel_failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL, queue TEXT NOT NULL, payload TEXT NOT NULL, exception TEXT NOT NULL, failed_at INTEGER NOT NULL);
    `);
    const clock = new FakeClock(new Date("2026-12-07T12:00:00.000Z"));
    let ranJob = false;

    const DemoJob = defineJob<{ ok: boolean }>({
      name: "DemoJob",
      handle() {
        ranJob = true;
      },
    });
    const queueDriver = new DatabaseQueueDriver({
      db,
      clock,
      jobs: [DemoJob],
      getContext: () => ({ clock }),
    });
    await queueDriver.dispatch(DemoJob, { ok: true });

    const schedule = defineSchedule((s) => {
      s.call("heartbeat", () => {}).everyMinute().description("System heartbeat");
    });

    try {
      const workRes = await runCli(["queue:work", "--once"], { appDir: ".", queueDriver });
      expect(workRes.exitCode).toBe(0);
      expect(workRes.stdout).toContain("Processed 1 job(s)");
      expect(ranJob).toBe(true);

      const failedRes = await runCli(["queue:failed"], { appDir: ".", queueDriver });
      expect(failedRes.exitCode).toBe(0);
      expect(failedRes.stdout).toContain("No failed jobs");

      const schedListRes = await runCli(["schedule:list"], { appDir: ".", schedule });
      expect(schedListRes.exitCode).toBe(0);
      expect(schedListRes.stdout).toContain("heartbeat");

      const schedRunRes = await runCli(["schedule:run"], {
        appDir: ".",
        schedule,
        runSchedule: () => runDueScheduledTasks({ clock } as any, schedule),
      });
      expect(schedRunRes.exitCode).toBe(0);
      expect(schedRunRes.stdout).toContain("heartbeat");
    } finally {
      sqlite.close();
    }
  });

  test("vendor:publish filters by package/tag and skips existing unless --force is passed", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "laravel-ts-pub-"));
    const pkg = definePackage({
      name: "demo/audit",
      publishables: [
        { tag: "audit-config", to: "config/audit.ts", content: "export const v = 1;\n" },
        { tag: "audit-views", to: "resources/views/audit.html", content: "<h1>Audit</h1>\n" },
      ],
    });
    const pkgV2 = definePackage({
      name: "demo/audit",
      publishables: [
        { tag: "audit-config", to: "config/audit.ts", content: "export const v = 2;\n" },
      ],
    });

    try {
      const first = await runCli(["vendor:publish", "--tag=audit-config"], {
        appDir: tmpDir,
        packages: [pkg],
      });
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain("Published: config/audit.ts");
      expect(existsSync(path.join(tmpDir, "resources/views/audit.html"))).toBe(false);

      const skipped = await runCli(["vendor:publish", "--tag=audit-config"], {
        appDir: tmpDir,
        packages: [pkgV2],
      });
      expect(skipped.stdout).toContain("Skipped (exists): config/audit.ts");

      const forced = await runCli(["vendor:publish", "--tag=audit-config", "--force"], {
        appDir: tmpDir,
        packages: [pkgV2],
      });
      expect(forced.stdout).toContain("Published: config/audit.ts");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("AST guardrail scanner ignores string literals/comments and queue:retry, queue:flush, and laravel new work cleanly", async () => {
    // AST immunity to strings and comments
    const cleanWithStrings = `
      // Date.now() in a comment and process.env in a string must NOT trigger violations
      export function note() {
        return "Date.now() Bun.sql import 'bun:sqlite' rememberToken";
      }
    `;
    expect(checkGuardrailsInSource("actions/note.ts", cleanWithStrings)).toEqual([]);

    // queue:retry + queue:flush + laravel new
    const { sqlite, db } = createBunSqliteDb(":memory:", laravelSqliteTables());
    sqlite.run(`
      CREATE TABLE laravel_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, reserved_at INTEGER, available_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE laravel_failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL, queue TEXT NOT NULL, payload TEXT NOT NULL, exception TEXT NOT NULL, failed_at INTEGER NOT NULL);
    `);
    const clock = new FakeClock();
    const BoomJob = defineJob({
      name: "BoomJob",
      tries: 1,
      handle() {
        throw new Error("boom");
      },
    });
    const queueDriver = new DatabaseQueueDriver({
      db,
      clock,
      jobs: [BoomJob],
      getContext: () => ({ clock }),
    });
    await queueDriver.dispatch(BoomJob, {});
    await queueDriver.workOnce();

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "laravel-ts-new-"));
    try {
      const retryRes = await runCli(["queue:retry", "all"], { appDir: ".", queueDriver });
      expect(retryRes.exitCode).toBe(0);
      expect(retryRes.stdout).toContain("Re-queued 1 failed job(s)");

      await queueDriver.workOnce();
      const flushRes = await runCli(["queue:flush"], { appDir: ".", queueDriver });
      expect(flushRes.exitCode).toBe(0);
      expect(await queueDriver.listFailed()).toHaveLength(0);

      const newRes = await runCli(["new", "my-blog"], { appDir: tmpDir });
      expect(newRes.exitCode).toBe(0);
      expect(existsSync(path.join(tmpDir, "my-blog/src/app.ts"))).toBe(true);
      expect(existsSync(path.join(tmpDir, "my-blog/src/entrypoints/worker.ts"))).toBe(true);
      expect(existsSync(path.join(tmpDir, "my-blog/AGENTS.md"))).toBe(true);
    } finally {
      sqlite.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
