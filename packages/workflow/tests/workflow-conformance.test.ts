import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { FakeClock, hours, minutes } from "@tamarak/laravel-ts-core";
import { laravelSqliteTables } from "@tamarak/laravel-ts-db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  DatabaseWorkflowStore,
  FakeWorkflows,
  WorkflowEngineImpl,
  defineWorkflow,
} from "../src";

function createWorkflowDb() {
  const sqlite = new Database(":memory:");
  sqlite.run(`
    CREATE TABLE laravel_workflows (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      state_json TEXT NOT NULL,
      wake_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `);
  const db = drizzle(sqlite, { schema: { ...laravelSqliteTables() } });
  return { sqlite, db };
}

describe("Conformance Suite 7: Durable Workflows", () => {
  test("step/do persists memoized results across crash & engine restart without re-executing side effects", async () => {
    const { sqlite, db } = createWorkflowDb();
    const clock = new FakeClock(new Date("2026-12-07T12:00:00.000Z"));
    let chargeCount = 0;
    let notifyCount = 0;
    let crashOnce = true;

    try {
      const InvoiceWorkflow = defineWorkflow<{ orderId: string }, { charged: number }>({
        name: "InvoiceWorkflow",
        version: 1,
        async run(run, input) {
          const charge = await run.step("charge-card", () => {
            chargeCount++;
            return { txId: `tx-${input.orderId}`, amount: 4200 };
          });

          if (crashOnce) {
            crashOnce = false;
            throw new Error("Simulated process crash after step 1");
          }

          await run.do("send-receipt", () => {
            notifyCount++;
            return { sent: true, txId: charge.txId };
          });

          return { charged: charge.amount };
        },
      });

      const store1 = new DatabaseWorkflowStore(db);
      const engine1 = new WorkflowEngineImpl({
        store: store1,
        clock,
        getContext: () => ({}),
        workflows: [InvoiceWorkflow],
      });

      const firstRun = await engine1.start(InvoiceWorkflow, { orderId: "ORD-1" }, { id: "wf-crash-1" });
      expect(firstRun.status).toBe("failed");
      expect(chargeCount).toBe(1);
      expect(notifyCount).toBe(0);

      // Simulate restarting with a completely fresh WorkflowEngineImpl instance over the persisted store
      const store2 = new DatabaseWorkflowStore(db);
      const engine2 = new WorkflowEngineImpl({
        store: store2,
        clock,
        getContext: () => ({}),
        workflows: [InvoiceWorkflow],
      });

      const replayed = await engine2.resume("wf-crash-1");
      expect(replayed.status).toBe("completed");
      expect(replayed.output).toEqual({ charged: 4200 });
      // Side effect from step 1 MUST NOT have executed again!
      expect(chargeCount).toBe(1);
      expect(notifyCount).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  test("sleep and waitForSignal suspend durably without blocking threads and resume on clock travel or signal", async () => {
    const { sqlite, db } = createWorkflowDb();
    const clock = new FakeClock(new Date("2026-12-07T12:00:00.000Z"));
    let step1Runs = 0;
    let step2Runs = 0;

    try {
      const OnboardingWorkflow = defineWorkflow<{ userId: number }, { approved: boolean; timedOut: boolean }>({
        name: "OnboardingWorkflow",
        async run(run, input) {
          await run.step("send-welcome", () => {
            step1Runs++;
            return `welcomed-${input.userId}`;
          });

          await run.sleep("cooldown", hours(2));

          const approval = await run.waitForSignal<{ approvedBy: string }>("manager-approval", "approved", {
            timeout: hours(24),
          });

          await run.step("finalize", () => {
            step2Runs++;
          });

          return {
            approved: !approval.timedOut && Boolean(approval.payload?.approvedBy),
            timedOut: approval.timedOut,
          };
        },
      });

      const engine = new WorkflowEngineImpl({
        store: new DatabaseWorkflowStore(db),
        clock,
        getContext: () => ({}),
        workflows: [OnboardingWorkflow],
      });

      // Suspend on sleep immediately (non-blocking)
      const started = await engine.start(OnboardingWorkflow, { userId: 7 }, { id: "wf-sleep-1" });
      expect(started.status).toBe("suspended");
      expect(step1Runs).toBe(1);
      expect(step2Runs).toBe(0);

      // Before wakeAt -> tick() does not resume
      clock.travel(minutes(60));
      expect(await engine.tick()).toBe(0);

      // Past 2h sleep -> tick() resumes and reaches waitForSignal suspension
      clock.travel(minutes(65));
      expect(await engine.tick()).toBe(1);
      const waiting = await engine.get("wf-sleep-1");
      expect(waiting?.status).toBe("suspended");
      expect(waiting?.waitingForSignal).toBe("approved");
      expect(step1Runs).toBe(1);

      // Deliver external signal -> completes workflow
      const completed = await engine.signal("wf-sleep-1", "approved", { approvedBy: "manager@example.com" });
      expect(completed.status).toBe("completed");
      expect(completed.output).toEqual({ approved: true, timedOut: false });
      expect(step1Runs).toBe(1);
      expect(step2Runs).toBe(1);

      // Test timeout path using FakeWorkflows
      const fake = new FakeWorkflows({ clock, getContext: () => ({}), workflows: [OnboardingWorkflow] });
      const timed = await fake.start(OnboardingWorkflow, { userId: 8 }, { id: "wf-timeout-1" });
      expect(timed.status).toBe("suspended");
      fake.assertStarted(OnboardingWorkflow);
      await fake.assertSuspended("wf-timeout-1");

      clock.travel(hours(3));
      await fake.tick(); // wakes sleep, enters waitForSignal
      clock.travel(hours(25));
      await fake.tick(); // wakes signal timeout
      const finalTimed = await fake.assertCompleted("wf-timeout-1");
      expect(finalTimed.output).toEqual({ approved: false, timedOut: true });
    } finally {
      sqlite.close();
    }
  });
});
