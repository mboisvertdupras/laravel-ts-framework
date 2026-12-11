import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { FakeClock, defineJob, seconds, type RedisClientLike } from "@tamarak/laravel-ts-core";
import { laravelSqliteTables } from "@tamarak/laravel-ts-db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  DatabaseQueueDriver,
  RedisQueueDriver,
  SqsQueueDriver,
  availableAtSeconds,
  type QueuedJobEnvelope,
  type SqsClientLike,
  type SqsMessage,
} from "../src";

// 2026-12-07T12:00:00Z, the instant the upstream queue tests use as their base.
const BASE = 1_796_644_800;
const at = (secondsAfterBase: number) => new Date((BASE + secondsAfterBase) * 1_000);

const Ping = defineJob<{ tag: string }>({ name: "Ping", handle() {} });

// Upstream rounds a delayed Unix timestamp up to its own unit (rust unix_millis, go unixMilli): +800us -> +1ms,
// +1ns -> +1ms, zero stays "now". Redis and database queues here keep whole seconds, so the same cases read:
describe("availableAtSeconds rounds delays up to a whole second", () => {
  const cases: Array<[nowMs: number, delayMs: number, want: number]> = [
    [BASE * 1_000 + 850, 0, BASE], // zero delay: the current second, floored
    [BASE * 1_000 + 850, -5_000, BASE], // negative: still "now"
    [BASE * 1_000 + 850, 9_999.95, BASE + 11], // 12:00:10.84995 -> :11
    [BASE * 1_000 + 200, 800, BASE + 1], // lands exactly on a second: no extra second
    [BASE * 1_000 + 200, 801, BASE + 2], // a millisecond past it: next second
    [BASE * 1_000, 1, BASE + 1], // 1ms (the 1ns case) -> next second
    [BASE * 1_000, 45_000, BASE + 45],
  ];
  for (const [nowMs, delayMs, want] of cases) {
    test(`now ${nowMs % 1_000}ms, delay ${delayMs}ms -> +${want - BASE}s`, () => {
      expect(availableAtSeconds(nowMs, delayMs)).toBe(want);
    });
  }
});

describe("RedisQueueDriver never runs a delayed job early", () => {
  class ZsetSpy {
    readonly scores: number[] = [];
    readonly ready: string[] = [];
    private readonly delayed = new Map<string, number>();
    async zadd(_key: string, score: number, member: string) {
      this.scores.push(score);
      this.delayed.set(member, score);
      return 1;
    }
    async zrangebyscore(_key: string, _min: number | string, max: number | string) {
      return [...this.delayed].filter(([, score]) => score <= Number(max)).map(([member]) => member);
    }
    async zrem(_key: string, member: string) {
      return this.delayed.delete(member) ? 1 : 0;
    }
    async rpush(_key: string, ...values: string[]) {
      this.ready.push(...values);
      return this.ready.length;
    }
    async lpop() {
      return this.ready.shift() ?? null;
    }
  }

  test("a sub-second delay is stored at the next whole second and runs only then", async () => {
    const clock = new FakeClock(new Date((BASE + 0.9) * 1_000));
    const redis = new ZsetSpy();
    const driver = new RedisQueueDriver({
      client: redis as unknown as RedisClientLike,
      clock,
      jobs: [Ping],
      getContext: () => ({ clock }),
    });

    await driver.dispatch(Ping, { tag: "later" }, { delay: { milliseconds: 1_500 } as any });
    expect(redis.scores).toEqual([BASE + 3]); // 12:00:02.4 rounds up to :03, floor would have said :02

    clock.freeze(new Date((BASE + 2.9) * 1_000));
    expect(await driver.workOnce()).toBe(false); // the floor would have run it here, 100ms early
    clock.freeze(at(3));
    expect(await driver.workOnce()).toBe(true);
  });

  test("a retry backoff rounds up too", async () => {
    const clock = new FakeClock(new Date((BASE + 0.9) * 1_000));
    const redis = new ZsetSpy();
    const Flaky = defineJob<{ tag: string }>({
      name: "Flaky",
      tries: 2,
      backoff: { milliseconds: 1_500 } as any,
      handle() {
        throw new Error("boom");
      },
    });
    const driver = new RedisQueueDriver({
      client: redis as unknown as RedisClientLike,
      clock,
      jobs: [Flaky],
      getContext: () => ({ clock }),
    });
    await driver.dispatch(Flaky, { tag: "x" });
    await driver.workOnce();
    expect(redis.scores).toEqual([BASE + 3]);
  });
});

describe("DatabaseQueueDriver never runs a delayed job early", () => {
  function setup(clock: FakeClock) {
    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE laravel_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, payload TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, reserved_at INTEGER, available_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE laravel_failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL, queue TEXT NOT NULL,
        payload TEXT NOT NULL, exception TEXT NOT NULL, failed_at INTEGER NOT NULL);
    `);
    const db = drizzle(sqlite, { schema: { ...laravelSqliteTables() } });
    const ran: string[] = [];
    const Tracked = defineJob<{ tag: string }>({
      name: "Tracked",
      tries: 2,
      backoff: { milliseconds: 1_500 } as any,
      handle(_c, p) {
        ran.push(p.tag);
        if (p.tag === "retry" && ran.length === 1) throw new Error("boom");
      },
    });
    const driver = new DatabaseQueueDriver({ db, clock, jobs: [Tracked], getContext: () => ({ clock }) });
    const availableAt = () =>
      (sqlite.query("SELECT available_at AS a FROM laravel_jobs ORDER BY id").all() as Array<{ a: number }>).map((r) => r.a);
    return { sqlite, driver, Tracked, ran, availableAt };
  }

  test("a delay is stored at the next whole second", async () => {
    const clock = new FakeClock(new Date((BASE + 0.5) * 1_000));
    const { sqlite, driver, Tracked, ran, availableAt } = setup(clock);
    try {
      await driver.dispatch(Tracked, { tag: "later" }, { delay: { milliseconds: 800 } as any });
      await driver.dispatch(Tracked, { tag: "now" });
      expect(availableAt()).toEqual([BASE + 2, BASE]); // 12:00:01.3 -> :02 (floor said :01), no delay -> :00

      expect(await driver.workOnce()).toBe(true); // "now"
      expect(await driver.workOnce()).toBe(false);
      clock.freeze(new Date((BASE + 1.9) * 1_000));
      expect(await driver.workOnce()).toBe(false);
      clock.freeze(at(2));
      expect(await driver.workOnce()).toBe(true);
      expect(ran).toEqual(["now", "later"]);
    } finally {
      sqlite.close();
    }
  });

  test("a retry backoff is stored at the next whole second", async () => {
    const clock = new FakeClock(new Date((BASE + 0.9) * 1_000));
    const { sqlite, driver, Tracked, ran, availableAt } = setup(clock);
    try {
      await driver.dispatch(Tracked, { tag: "retry" });
      expect(await driver.workOnce()).toBe(true); // fails, released with a 1.5s backoff
      expect(availableAt()).toEqual([BASE + 3]); // 12:00:02.4 -> :03
      clock.freeze(new Date((BASE + 2.9) * 1_000));
      expect(await driver.workOnce()).toBe(false);
      clock.freeze(at(3));
      expect(await driver.workOnce()).toBe(true);
      expect(ran).toEqual(["retry", "retry"]);
    } finally {
      sqlite.close();
    }
  });
});

// SQS: rust multi_hop_delays_round_up_and_preserve_available_at, go TestMultiHopDelayDoesNotDeliverEarly.
describe("SqsQueueDriver delays", () => {
  interface Stored extends SqsMessage {
    visibleAt: number;
  }

  /** A fake SQS that hides delayed messages, as the real one does, against a FakeClock. */
  function fakeSqs(clock: FakeClock) {
    const messages: Stored[] = [];
    const sends: Array<{ delaySeconds?: number; envelope: QueuedJobEnvelope }> = [];
    const deleted: string[] = [];
    let n = 0;
    const client: SqsClientLike = {
      async sendMessage(body, opts) {
        sends.push({ delaySeconds: opts?.delaySeconds, envelope: JSON.parse(body) });
        const id = `m${++n}`;
        messages.push({ messageId: id, receiptHandle: `rh-${id}`, body, visibleAt: clock.now().getTime() + (opts?.delaySeconds ?? 0) * 1_000 });
        return id;
      },
      async receiveMessages() {
        const visible = messages.find((m) => m.visibleAt <= clock.now().getTime());
        return visible ? [visible] : [];
      },
      async deleteMessage(rh) {
        deleted.push(rh);
        const i = messages.findIndex((m) => m.receiptHandle === rh);
        if (i >= 0) messages.splice(i, 1);
      },
    };
    return { client, messages, sends, deleted };
  }

  const make = (clock: FakeClock, client: SqsClientLike, ran: string[]) => {
    const Task = defineJob<{ tag: string }>({
      name: "Task",
      handle(_c, p) {
        ran.push(p.tag);
      },
    });
    return { Task, driver: new SqsQueueDriver({ client, clock, jobs: [Task], getContext: () => ({ clock }) }) };
  };

  test("delaySeconds rounds up and caps at 900", async () => {
    const clock = new FakeClock(at(0));
    const { client, sends } = fakeSqs(clock);
    const { Task, driver } = make(clock, client, []);

    await driver.dispatch(Task, { tag: "a" }, { delay: { milliseconds: 58_850 } as any });
    await driver.dispatch(Task, { tag: "b" }, { delay: { milliseconds: 1 } as any });
    await driver.dispatch(Task, { tag: "c" });
    await driver.dispatch(Task, { tag: "d" }, { delay: seconds(900) });
    expect(sends.map((s) => s.delaySeconds)).toEqual([59, 1, undefined, 900]);
    expect(sends.map((s) => s.envelope.availableAt)).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("a delay over 900s sends 900 and carries availableAt rounded up to the second", async () => {
    // 12:00:00.805 + 15m59.995s = 12:16:00.800 -> 12:16:01 (base + 961)
    const clock = new FakeClock(new Date((BASE + 0.805) * 1_000));
    const { client, sends } = fakeSqs(clock);
    const { Task, driver } = make(clock, client, []);
    await driver.dispatch(Task, { tag: "long" }, { delay: { milliseconds: 15 * 60_000 + 59_995 } as any });
    expect(sends[0]!.delaySeconds).toBe(900);
    expect(sends[0]!.envelope.availableAt).toBe(BASE + 961);

    // 12:00:00.200 + 15m59.8s = 12:16:00 exactly -> base + 960
    const clock2 = new FakeClock(new Date((BASE + 0.2) * 1_000));
    const second = fakeSqs(clock2);
    const other = make(clock2, second.client, []);
    await other.driver.dispatch(other.Task, { tag: "long" }, { delay: { milliseconds: 15 * 60_000 + 59_800 } as any });
    expect(second.sends[0]!.envelope.availableAt).toBe(BASE + 960);
  });

  test("an early message is sent on with the remaining delay, availableAt preserved, and the original deleted", async () => {
    const target = BASE + 961;
    const body = (extra: Partial<QueuedJobEnvelope> = {}) =>
      JSON.stringify({ uuid: "u", jobName: "Task", queue: "sqs", payload: { tag: "long" }, tries: 3, attempt: 0, availableAt: target, ...extra });

    for (const [now, wantDelay] of [
      [BASE + 902.15, 59], // 58.85s left -> 59
      [BASE + 960.9, 1], // 100ms left -> 1
    ] as const) {
      const clock = new FakeClock(new Date(now * 1_000));
      const { client, messages, sends, deleted } = fakeSqs(clock);
      const ran: string[] = [];
      const { driver } = make(clock, client, ran);
      messages.push({ messageId: "orig", receiptHandle: "rh-orig", body: body(), visibleAt: 0 });

      expect(await driver.workOnce()).toBe(false); // nothing due yet
      expect(ran).toEqual([]);
      expect(deleted).toEqual(["rh-orig"]);
      expect(sends).toHaveLength(1);
      expect(sends[0]!.delaySeconds).toBe(wantDelay);
      expect(sends[0]!.envelope.availableAt).toBe(target);
    }
  });

  test("a message at or past availableAt runs, and one without availableAt runs at once", async () => {
    const target = BASE + 961;
    const clock = new FakeClock(at(961));
    const { client, messages } = fakeSqs(clock);
    const ran: string[] = [];
    const { driver } = make(clock, client, ran);
    const env = (tag: string, extra: Partial<QueuedJobEnvelope>) =>
      JSON.stringify({ uuid: tag, jobName: "Task", queue: "sqs", payload: { tag }, tries: 3, attempt: 0, ...extra });
    messages.push({ messageId: "1", receiptHandle: "rh1", body: env("due", { availableAt: target }), visibleAt: 0 });
    messages.push({ messageId: "2", receiptHandle: "rh2", body: env("plain", {}), visibleAt: 0 });
    messages.push({ messageId: "3", receiptHandle: "rh3", body: env("legacy-zero", { availableAt: 0 }), visibleAt: 0 });
    expect(await driver.workOnce()).toBe(true);
    expect(await driver.workOnce()).toBe(true);
    expect(await driver.workOnce()).toBe(true);
    expect(ran).toEqual(["due", "plain", "legacy-zero"]);
  });

  test("a 40 minute delay takes three hops and runs at its time, never before", async () => {
    const clock = new FakeClock(new Date((BASE + 0.4) * 1_000));
    const { client, sends } = fakeSqs(clock);
    const ran: string[] = [];
    const { Task, driver } = make(clock, client, ran);
    await driver.dispatch(Task, { tag: "forty" }, { delay: seconds(40 * 60) });
    const due = BASE + 2_401; // 12:40:00.4 -> 12:40:01

    expect(sends.map((s) => s.delaySeconds)).toEqual([900]);
    expect(sends[0]!.envelope.availableAt).toBe(due);

    // Poll once a second, as a worker would, for just over 40 minutes.
    let runAt: number | undefined;
    for (let t = 1; t <= 2_500 && runAt === undefined; t++) {
      clock.freeze(new Date((BASE + 0.4 + t) * 1_000));
      if (await driver.workOnce()) runAt = clock.now().getTime() / 1_000;
    }
    expect(ran).toEqual(["forty"]);
    expect(runAt).toBeGreaterThanOrEqual(due);
    expect(runAt).toBeLessThan(due + 1.5);
    // Hops: 900s, 900s, then 600.6s left rounds up to 601 (SQS counts whole seconds).
    expect(sends.map((s) => s.delaySeconds)).toEqual([900, 900, 601]);
    expect(new Set(sends.map((s) => s.envelope.availableAt))).toEqual(new Set([due]));
  });
});
