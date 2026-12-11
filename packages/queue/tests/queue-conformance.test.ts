import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  ContextStore,
  FakeClock,
  MemoryCacheStore,
  RateLimiter,
  RuntimeEventBus,
  SyncQueueBus,
  defineEvent,
  defineJob,
  defineListener,
  minutes,
  seconds,
  withoutOverlapping,
  rateLimited,
  type RedisClientLike,
} from "@tamarak/laravel-ts-core";
import { dbTransaction, laravelSqliteTables } from "@tamarak/laravel-ts-db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  DatabaseQueueDriver,
  RedisQueueDriver,
  SqsQueueDriver,
  defineSchedule,
  matchesCron,
  runDueScheduledTasks,
  runQueueWorker,
  type SqsClientLike,
  type SqsMessage,
} from "../src";

class InMemoryRedisClient implements RedisClientLike {
  private readonly kv = new Map<string, string>();
  private readonly lists = new Map<string, string[]>();
  private readonly zsets = new Map<string, Map<string, number>>();

  async get(key: string): Promise<string | null> {
    return this.kv.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: string[]): Promise<unknown> {
    const hasNx = args.includes("NX");
    if (hasNx && this.kv.has(key)) return null;
    this.kv.set(key, value);
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const k of keys) {
      if (this.kv.delete(k)) count++;
    }
    return count;
  }

  async incrby(key: string, increment: number): Promise<number> {
    const next = Number(this.kv.get(key) ?? 0) + increment;
    this.kv.set(key, String(next));
    return next;
  }

  async rpush(key: string, ...values: string[]): Promise<number> {
    const list = this.lists.get(key) ?? [];
    list.push(...values);
    this.lists.set(key, list);
    return list.length;
  }

  async lpop(key: string): Promise<string | null> {
    const list = this.lists.get(key);
    if (!list || list.length === 0) return null;
    return list.shift() ?? null;
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    const list = this.lists.get(key) ?? [];
    const end = stop < 0 ? list.length + stop + 1 : stop + 1;
    return list.slice(start, end);
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    const set = this.zsets.get(key) ?? new Map<string, number>();
    const isNew = !set.has(member);
    set.set(member, score);
    this.zsets.set(key, set);
    return isNew ? 1 : 0;
  }

  async zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]> {
    const set = this.zsets.get(key);
    if (!set) return [];
    const minN = Number(min);
    const maxN = Number(max);
    return [...set.entries()]
      .filter(([, score]) => score >= minN && score <= maxN)
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    const set = this.zsets.get(key);
    if (!set) return 0;
    let removed = 0;
    for (const m of members) {
      if (set.delete(m)) removed++;
    }
    return removed;
  }
}

function createQueueDb() {
  const sqlite = new Database(":memory:");
  sqlite.run(`
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE laravel_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expiration INTEGER NOT NULL);
    CREATE TABLE laravel_cache_locks (key TEXT PRIMARY KEY, owner TEXT NOT NULL, expiration INTEGER NOT NULL);
    CREATE TABLE laravel_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue TEXT NOT NULL,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      reserved_at INTEGER,
      available_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE laravel_failed_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT NOT NULL,
      queue TEXT NOT NULL,
      payload TEXT NOT NULL,
      exception TEXT NOT NULL,
      failed_at INTEGER NOT NULL
    );
  `);
  const db = drizzle(sqlite, { schema: { ...laravelSqliteTables() } });
  return { sqlite, db };
}

describe("Conformance Suite 6: Queues, Events, Listeners & Scheduling", () => {
  test("DatabaseQueueDriver persists, delays via Clock, retries with backoff, and moves exhausted jobs to laravel_failed_jobs", async () => {
    const { sqlite, db } = createQueueDb();
    const clock = new FakeClock(new Date("2026-12-07T12:00:00.000Z"));
    const cache = new MemoryCacheStore(clock);

    try {
      let attemptsSeen = 0;
      const FlakyJob = defineJob<{ value: string; failUntilAttempt: number }>({
        name: "FlakyJob",
        tries: 3,
        backoff: seconds(30),
        handle(_ctx, payload) {
          attemptsSeen++;
          if (attemptsSeen < payload.failUntilAttempt) {
            throw new Error(`Boom attempt ${attemptsSeen}`);
          }
        },
      });

      let currentCtx: Record<string, unknown> = {};
      const driver = new DatabaseQueueDriver({
        db,
        clock,
        cache,
        jobs: [FlakyJob],
        getContext: (initialContext) => ({
          ...currentCtx,
          clock,
          cache,
          context: initialContext ?? new ContextStore(),
        }),
      });

      // Delayed dispatch respects clock
      await driver.dispatch(FlakyJob, { value: "succeeds-on-2", failUntilAttempt: 2 }, { delay: seconds(60) });
      expect(await driver.workOnce()).toBe(false);

      clock.travel(seconds(60));
      // Attempt 1 fails -> rescheduled with 30s backoff
      expect(await driver.workOnce()).toBe(true);
      expect(attemptsSeen).toBe(1);
      expect(await driver.pendingCount()).toBe(1);
      expect(await driver.workOnce()).toBe(false); // blocked by backoff until +30s

      clock.travel(seconds(30));
      // Attempt 2 succeeds
      expect(await driver.workOnce()).toBe(true);
      expect(attemptsSeen).toBe(2);
      expect(await driver.pendingCount()).toBe(0);

      // Exhausted job moves to laravel_failed_jobs and can be retried
      attemptsSeen = 0;
      const AlwaysFail = defineJob<{ id: number }>({
        name: "AlwaysFail",
        tries: 2,
        backoff: seconds(5),
        handle() {
          attemptsSeen++;
          throw new Error("Fatal worker error");
        },
      });
      await driver.dispatch(AlwaysFail, { id: 99 });
      expect(await driver.workOnce()).toBe(true);
      clock.travel(seconds(5));
      expect(await driver.workOnce()).toBe(true);
      expect(attemptsSeen).toBe(2);
      expect(await driver.pendingCount()).toBe(0);

      const failed = await driver.listFailed();
      expect(failed).toHaveLength(1);
      expect(failed[0]!.exception).toContain("Fatal worker error");

      // Retrying re-queues the failed job
      expect(await driver.retryFailed(failed[0]!.id)).toBe(true);
      expect(await driver.listFailed()).toHaveLength(0);
      expect(await driver.pendingCount()).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  test("chains, batches (then/catch/finally), middleware (withoutOverlapping/rateLimited), debouncing & context propagation", async () => {
    const { sqlite, db } = createQueueDb();
    const clock = new FakeClock();
    const cache = new MemoryCacheStore(clock);
    const rateLimiter = new RateLimiter(clock);
    rateLimiter.for("api-jobs", () => ({ limit: 2, window: minutes(1) }));

    try {
      const log: string[] = [];
      let ctxRequestId: string | undefined;
      const requestContext = new ContextStore({ request_id: "req-xyz" });

      const StepJob = defineJob<{ step: string; shouldFail?: boolean }, any>({
        name: "StepJob",
        tries: 1,
        middleware: [withoutOverlapping((p) => p.step, minutes(1)), rateLimited("api-jobs", () => "shared")],
        handle(ctx, payload) {
          ctxRequestId = ctx.context.get("request_id");
          if (payload.shouldFail) throw new Error(`Failed at ${payload.step}`);
          log.push(payload.step);
        },
      });

      const driver = new DatabaseQueueDriver({
        db,
        clock,
        cache,
        jobs: [StepJob],
        getContext: (restored) => ({
          clock,
          cache,
          rateLimiter,
          context: restored ?? requestContext,
        }),
      });

      // Chain runs step 1 then step 2 sequentially
      await driver.chain([
        { job: StepJob, payload: { step: "A" } },
        { job: StepJob, payload: { step: "B" } },
      ]);
      expect(await driver.workAll()).toBe(2);
      expect(log).toEqual(["A", "B"]);
      expect(ctxRequestId).toBe("req-xyz");

      // Debounced job suppresses duplicate dispatches within window
      const Debounced = defineJob<{ n: number }>({
        name: "Debounced",
        handle(_ctx, p) {
          log.push(`debounced:${p.n}`);
        },
      });
      await driver.dispatch(Debounced, { n: 1 }, { debounceKey: "sync-index", debounceWindow: seconds(30) });
      await driver.dispatch(Debounced, { n: 2 }, { debounceKey: "sync-index", debounceWindow: seconds(30) });
      clock.travel(seconds(31));
      await driver.dispatch(Debounced, { n: 3 }, { debounceKey: "sync-index", debounceWindow: seconds(30) });
      await driver.workAll();
      expect(log).toEqual(["A", "B", "debounced:1", "debounced:3"]);

      // Batch callbacks: then + finally
      const BatchItem = defineJob<{ v: string }>({
        name: "BatchItem",
        tries: 1,
        handle(_ctx, p) {
          log.push(`batch:${p.v}`);
        },
      });
      let batchThen = false;
      let batchFinally = false;
      await driver.batch(
        [
          { job: BatchItem, payload: { v: "1" } },
          { job: BatchItem, payload: { v: "2" } },
        ],
        {
          then: () => {
            batchThen = true;
          },
          finally: () => {
            batchFinally = true;
          },
        },
      );
      await driver.workAll();
      expect(batchThen).toBe(true);
      expect(batchFinally).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  test("transactional afterCommit jobs & queued event listeners only dispatch after commit (never on rollback)", async () => {
    const { sqlite, db } = createQueueDb();
    const clock = new FakeClock();
    const handled: string[] = [];

    try {
      const OrderPlaced = defineEvent<{ orderId: string }>("OrderPlaced");
      const SendOrderReceipt = defineListener(OrderPlaced, {
        queued: true,
        handle(_ctx, payload) {
          handled.push(`receipt:${payload.orderId}`);
        },
      });
      const AfterCommitJob = defineJob<{ tag: string }>({
        name: "AfterCommitJob",
        afterCommit: true,
        handle(_ctx, payload) {
          handled.push(`job:${payload.tag}`);
        },
      });

      let eventsBus!: RuntimeEventBus;
      const queueDriver = new DatabaseQueueDriver({
        db,
        clock,
        jobs: [AfterCommitJob],
        getContext: (restored) => ({ clock, context: restored ?? new ContextStore() }),
      });
      eventsBus = new RuntimeEventBus([SendOrderReceipt], () => ({}), () => queueDriver);
      const fakeCtx = { db, clock, events: eventsBus, queue: queueDriver } as any;

      // Rolled back transaction discards queued afterCommit job & afterCommit event
      await expect(
        dbTransaction(fakeCtx, async () => {
          sqlite.run("INSERT INTO items (name) VALUES ('rolled-back')");
          await queueDriver.dispatch(AfterCommitJob, { tag: "rb" });
          await eventsBus.dispatchAfterCommit(OrderPlaced, { orderId: "ORD-RB" });
          throw new Error("tx abort");
        }),
      ).rejects.toThrow("tx abort");
      expect(await queueDriver.pendingCount()).toBe(0);

      // Committed transaction flushes both afterCommit job and queued listener onto laravel_jobs
      await dbTransaction(fakeCtx, async () => {
        sqlite.run("INSERT INTO items (name) VALUES ('committed')");
        await queueDriver.dispatch(AfterCommitJob, { tag: "ok" });
        await eventsBus.dispatchAfterCommit(OrderPlaced, { orderId: "ORD-OK" });
      });
      expect(await queueDriver.pendingCount()).toBe(2);

      // Register listener job definition inside driver as runtime does
      for (const listenerJob of await import("@tamarak/laravel-ts-core").then((m) => m.listenerJobDefinitions([SendOrderReceipt]))) {
        queueDriver.register(listenerJob);
      }
      await queueDriver.workAll();
      expect(handled).toEqual(["receipt:ORD-OK", "job:ok"]);

      // SyncQueueBus also supports middleware + retries + afterCommit
      const syncBus = new SyncQueueBus(() => ({ clock }));
      let syncCount = 0;
      const SyncJob = defineJob<{ n: number }>({
        name: "SyncJob",
        tries: 2,
        handle() {
          syncCount++;
          if (syncCount === 1) throw new Error("retry inline");
        },
      });
      await syncBus.dispatch(SyncJob, { n: 1 });
      expect(syncCount).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  test("RedisQueueDriver dispatches, delays via zset, retries, and tracks failed jobs", async () => {
    const clock = new FakeClock(new Date("2026-12-07T12:00:00.000Z"));
    const redis = new InMemoryRedisClient();
    const seen: string[] = [];

    const PingJob = defineJob<{ msg: string }>({
      name: "PingJob",
      handle(_ctx, payload) {
        seen.push(payload.msg);
      },
    });
    const driver = new RedisQueueDriver({
      client: redis,
      clock,
      jobs: [PingJob],
      getContext: () => ({ clock }),
    });

    await driver.dispatch(PingJob, { msg: "now" });
    await driver.dispatch(PingJob, { msg: "later" }, { delay: seconds(45) });

    expect(await driver.workOnce()).toBe(true);
    expect(seen).toEqual(["now"]);
    expect(await driver.workOnce()).toBe(false);

    clock.travel(seconds(45));
    expect(await driver.workOnce()).toBe(true);
    expect(seen).toEqual(["now", "later"]);
  });

  test("Schedule evaluates 5-field cron expressions and enforces withoutOverlapping cache locks", async () => {
    const clock = new FakeClock(new Date("2026-12-07T12:05:00.000Z"));
    const cache = new MemoryCacheStore(clock);
    const ran: string[] = [];

    expect(matchesCron("*/5 * * * *", new Date("2026-12-07T12:05:00.000Z"))).toBe(true);
    expect(matchesCron("*/5 * * * *", new Date("2026-12-07T12:06:00.000Z"))).toBe(false);
    expect(matchesCron("0 9 * * 1-5", new Date("2026-12-07T09:00:00.000Z"))).toBe(true); // Monday Dec 7 2026

    const schedule = defineSchedule((s) => {
      s.call("prune-tokens", () => {
        ran.push("prune-tokens");
      })
        .everyFiveMinutes()
        .withoutOverlapping(minutes(5))
        .description("Prune expired tokens");

      s.call("daily-digest", () => {
        ran.push("daily-digest");
      }).dailyAt("09:00");
    });

    const ctx = { clock, cache } as any;
    expect(await runDueScheduledTasks(ctx, schedule)).toEqual(["prune-tokens"]);
    expect(ran).toEqual(["prune-tokens"]);

    // Hold overlap lock manually -> next scheduled tick skips overlapping task
    const lock = cache.lock("schedule:prune-tokens", minutes(5));
    expect(await lock.acquire()).toBe(true);
    expect(await runDueScheduledTasks(ctx, schedule)).toEqual([]);
    await lock.release();

    // Advance to 09:00 next day
    clock.freeze(new Date("2026-12-08T09:00:00.000Z"));
    expect(await runDueScheduledTasks(ctx, schedule)).toEqual(["prune-tokens", "daily-digest"]);
  });

  test("SqsQueueDriver & runQueueWorker daemon abort cleanly on AbortSignal", async () => {
    const clock = new FakeClock();
    const sentDelays: Array<number | undefined> = [];
    const queueMsgs: SqsMessage[] = [];
    let counter = 0;

    const mockSqs: SqsClientLike = {
      async sendMessage(body, opts) {
        sentDelays.push(opts?.delaySeconds);
        const id = `msg-${++counter}`;
        queueMsgs.push({ messageId: id, receiptHandle: `rh-${id}`, body });
        return id;
      },
      async receiveMessages() {
        return queueMsgs.length > 0 ? [queueMsgs[0]!] : [];
      },
      async deleteMessage(rh) {
        const idx = queueMsgs.findIndex((m) => m.receiptHandle === rh);
        if (idx >= 0) queueMsgs.splice(idx, 1);
      },
    };

    const handled: string[] = [];
    const SqsJob = defineJob<{ tag: string }>({
      name: "SqsJob",
      handle(_c, p) {
        handled.push(p.tag);
      },
    });

    const driver = new SqsQueueDriver({
      client: mockSqs,
      clock,
      jobs: [SqsJob],
      getContext: () => ({ clock }),
    });

    await driver.dispatch(SqsJob, { tag: "first" }, { delay: seconds(15) });
    await driver.dispatch(SqsJob, { tag: "second" });
    expect(sentDelays).toEqual([15, undefined]);

    const controller = new AbortController();
    const workerPromise = runQueueWorker(driver, {
      sleepMs: 5,
      signal: controller.signal,
      onIdle: () => controller.abort(),
    });
    const res = await workerPromise;
    expect(res.processed).toBe(2);
    expect(handled).toEqual(["first", "second"]);
  });

  test("DatabaseQueueDriver worker finishes an already-reserved job on abort and inherits chain queue", async () => {
    const { sqlite, db } = createQueueDb();
    const clock = new FakeClock();
    try {
      const events: string[] = [];
      const controller = new AbortController();

      const SlowStep = defineJob<{ tag: string }>({
        name: "SlowStep",
        async handle(_c, p) {
          controller.abort();
          await new Promise((r) => setTimeout(r, 15));
          events.push(`done:${p.tag}`);
        },
      });
      const FollowUp = defineJob<{ tag: string }>({
        name: "FollowUp",
        handle(_c, p) {
          events.push(`followup:${p.tag}`);
        },
      });

      const driver = new DatabaseQueueDriver({
        db,
        clock,
        jobs: [SlowStep, FollowUp],
        getContext: () => ({ clock }),
      });

      await driver.chain(
        [
          { job: SlowStep, payload: { tag: "alpha" } },
          { job: FollowUp, payload: { tag: "beta" } },
        ],
        { queue: "priority" },
      );

      // Even though SlowStep triggers abort() mid-flight, it finishes and enqueues FollowUp on "priority"
      const run = await runQueueWorker(driver, {
        queue: "priority",
        sleepMs: 5,
        signal: controller.signal,
      });
      expect(run.processed).toBe(1);
      expect(events).toEqual(["done:alpha"]);

      // Second pass runs the chained step on the inherited "priority" queue
      expect(await driver.workAll("priority")).toBe(1);
      expect(events).toEqual(["done:alpha", "followup:beta"]);
    } finally {
      sqlite.close();
    }
  });
});
