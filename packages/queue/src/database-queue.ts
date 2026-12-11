import {
  ContextStore,
  randomHex,
  resolveJobBackoffMs,
  runJobWithMiddleware,
  type CacheStore,
  type Clock,
  type JobDefinition,
  type QueueBatchHandle,
  type QueueBatchOptions,
  type QueueBus,
  type QueueDispatchOptions,
  type QueueStep,
} from "@tamarak/laravel-ts-core";
import { laravelSqliteTables } from "@tamarak/laravel-ts-db";
import { and, asc, eq, isNull, lte } from "drizzle-orm";
import {
  availableAtSeconds,
  type BatchTrackerState,
  type FailedJobRecord,
  type QueuedJobEnvelope,
  type SerializedQueueStep,
} from "./envelope.js";

const defaultTables = laravelSqliteTables();

export interface DatabaseQueueDriverOptions {
  readonly db: any;
  readonly clock: Clock;
  readonly getContext: (initialContext?: ContextStore) => unknown;
  readonly jobs?: readonly JobDefinition<any, any>[];
  readonly cache?: CacheStore;
  readonly dialect?: "sqlite" | "postgres";
  readonly tables?: {
    readonly laravelJobs?: any;
    readonly laravelFailedJobs?: any;
  };
}

/**
 * Persistent Drizzle SQL QueueBus driver using `laravel_jobs` and `laravel_failed_jobs`.
 * Compatible with Bun SQLite, Cloudflare D1, and PostgreSQL (`FOR UPDATE SKIP LOCKED`).
 */
export class DatabaseQueueDriver implements QueueBus {
  private readonly db: any;
  private readonly clock: Clock;
  private readonly getContext: (initialContext?: ContextStore) => unknown;
  private readonly cache?: CacheStore;
  private readonly dialect: "sqlite" | "postgres";
  private readonly jobsTable: any;
  private readonly failedJobsTable: any;
  private readonly registry = new Map<string, JobDefinition<any, any>>();
  private readonly batches = new Map<string, BatchTrackerState>();
  private afterCommitQueue: Array<() => Promise<void>> = [];
  private transactionDepth = 0;

  constructor(options: DatabaseQueueDriverOptions) {
    this.db = options.db;
    this.clock = options.clock;
    this.getContext = options.getContext;
    this.cache = options.cache;
    this.dialect = options.dialect ?? "sqlite";
    this.jobsTable = options.tables?.laravelJobs ?? defaultTables.laravelJobs;
    this.failedJobsTable = options.tables?.laravelFailedJobs ?? defaultTables.laravelFailedJobs;
    for (const job of options.jobs ?? []) {
      this.register(job);
    }
  }

  register(job: JobDefinition<any, any>): this {
    this.registry.set(job.name, job);
    return this;
  }

  beginTransactionScope(): void {
    this.transactionDepth++;
  }

  async commitTransactionScope(): Promise<void> {
    if (this.transactionDepth > 0) this.transactionDepth--;
    if (this.transactionDepth === 0 && this.afterCommitQueue.length > 0) {
      const pending = this.afterCommitQueue;
      this.afterCommitQueue = [];
      for (const fn of pending) {
        await fn();
      }
    }
  }

  rollbackTransactionScope(): void {
    if (this.transactionDepth > 0) this.transactionDepth--;
    if (this.transactionDepth === 0) {
      this.afterCommitQueue = [];
    }
  }

  async dispatch<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    options: QueueDispatchOptions = {},
  ): Promise<void> {
    this.register(job);
    const afterCommit = options.afterCommit ?? job.afterCommit ?? false;
    if (afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(() => this.enqueueJob(job, payload, options));
      return;
    }
    await this.enqueueJob(job, payload, options);
  }

  async chain(steps: readonly QueueStep[], options: QueueDispatchOptions = {}): Promise<void> {
    const validSteps = steps.filter((s) => Boolean(s?.job));
    if (validSteps.length === 0) return;
    for (const step of validSteps) {
      this.register(step.job);
    }
    const run = async () => {
      const first = validSteps[0]!;
      const rest: SerializedQueueStep[] = validSteps.slice(1).map((s) => ({
        jobName: s.job.name,
        payload: s.payload,
      }));
      await this.enqueueEnvelope(
        {
          uuid: randomHex(16),
          jobName: first.job.name,
          queue: options.queue ?? first.job.queue ?? "default",
          payload: first.payload,
          tries: first.job.tries ?? 3,
          attempt: 0,
          context: this.captureContext(),
          chain: rest,
          ...(options.queue ? { chainQueue: options.queue } : {}),
        },
        options,
      );
    };

    if (options.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(run);
      return;
    }
    await run();
  }

  async batch(steps: readonly QueueStep[], options: QueueBatchOptions = {}): Promise<QueueBatchHandle> {
    const batchId = `batch-${randomHex(8)}`;
    for (const step of steps) {
      this.register(step.job);
    }

    const enqueueAll = async () => {
      if (steps.length === 0) {
        const ctx = this.getContext();
        if (options.then) await options.then(ctx, batchId);
        if (options.finally) await options.finally(ctx, batchId);
        return;
      }

      this.batches.set(batchId, {
        batchId,
        remaining: steps.length,
        failed: false,
        finished: false,
        options,
      });

      for (const step of steps) {
        await this.enqueueEnvelope(
          {
            uuid: randomHex(16),
            jobName: step.job.name,
            queue: options.queue ?? step.job.queue ?? "default",
            payload: step.payload,
            tries: step.job.tries ?? 3,
            attempt: 0,
            context: this.captureContext(),
            batchId,
          },
          options,
        );
      }
    };

    if (options.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(enqueueAll);
      return { batchId };
    }
    await enqueueAll();
    return { batchId };
  }

  async reserveNext(queue = "default"): Promise<{ id: number; payload: string; attempts: number } | null> {
    const nowSec = this.clock.unixSeconds();
    if (this.dialect === "postgres" && typeof this.db.$client?.unsafe === "function") {
      const sqlQuery = `
        WITH next_job AS (
          SELECT id FROM laravel_jobs
          WHERE queue = $1 AND reserved_at IS NULL AND available_at <= $2
          ORDER BY available_at ASC, id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE laravel_jobs j
        SET reserved_at = $2
        FROM next_job
        WHERE j.id = next_job.id
        RETURNING j.id, j.payload, j.attempts
      `;
      const claimed = (await this.db.$client.unsafe(sqlQuery, [queue, nowSec])) as Array<{
        id: number;
        payload: string;
        attempts: number;
      }>;
      return claimed[0] ?? null;
    }

    const rows = (await this.db
      .select()
      .from(this.jobsTable)
      .where(
        and(
          eq(this.jobsTable.queue, queue),
          isNull(this.jobsTable.reservedAt),
          lte(this.jobsTable.availableAt, nowSec),
        ),
      )
      .orderBy(asc(this.jobsTable.availableAt), asc(this.jobsTable.id))
      .limit(1)) as Array<{
      id: number;
      queue: string;
      payload: string;
      attempts: number;
      reservedAt: number | null;
      availableAt: number;
      createdAt: number;
    }>;

    const row = rows[0];
    if (!row) return null;

    await this.db
      .update(this.jobsTable)
      .set({ reservedAt: nowSec })
      .where(and(eq(this.jobsTable.id, row.id), isNull(this.jobsTable.reservedAt)));

    return { id: row.id, payload: row.payload, attempts: row.attempts };
  }

  async processReserved(row: { id: number; payload: string; attempts: number }): Promise<void> {
    const envelope = JSON.parse(row.payload) as QueuedJobEnvelope;
    const job = this.registry.get(envelope.jobName);
    if (!job) {
      await this.recordFailure(row.id, envelope, new Error(`Unregistered job "${envelope.jobName}".`));
      return;
    }

    const attempt = (envelope.attempt ?? row.attempts ?? 0) + 1;
    const restoredContext = envelope.context ? new ContextStore(envelope.context) : new ContextStore();
    const ctx = this.getContext(restoredContext);

    try {
      await runJobWithMiddleware(ctx, job, envelope.payload);
      await this.db.delete(this.jobsTable).where(eq(this.jobsTable.id, row.id));

      if (envelope.chain && envelope.chain.length > 0) {
        const [nextStep, ...remainingChain] = envelope.chain;
        if (nextStep) {
          const nextJob = this.registry.get(nextStep.jobName);
          await this.enqueueEnvelope(
            {
              uuid: randomHex(16),
              jobName: nextStep.jobName,
              queue: envelope.chainQueue ?? nextJob?.queue ?? envelope.queue,
              payload: nextStep.payload,
              tries: nextJob?.tries ?? 3,
              attempt: 0,
              context: envelope.context,
              chain: remainingChain,
              ...(envelope.chainQueue ? { chainQueue: envelope.chainQueue } : {}),
            },
            {},
          );
        }
      }

      if (envelope.batchId) {
        await this.completeBatchStep(envelope.batchId, ctx);
      }
    } catch (err) {
      const maxTries = Math.max(1, envelope.tries ?? job.tries ?? 1);
      if (attempt < maxTries) {
        const backoffMs = resolveJobBackoffMs(job, attempt);
        const nextAvailableAt = availableAtSeconds(this.clock.now().getTime(), backoffMs);
        const updatedEnvelope: QueuedJobEnvelope = { ...envelope, attempt };
        await this.db
          .update(this.jobsTable)
          .set({
            attempts: attempt,
            reservedAt: null,
            availableAt: nextAvailableAt,
            payload: JSON.stringify(updatedEnvelope),
          })
          .where(eq(this.jobsTable.id, row.id));
      } else {
        await this.recordFailure(row.id, { ...envelope, attempt }, err);
        if (envelope.batchId) {
          await this.failBatchStep(envelope.batchId, err, ctx);
        }
      }
    }
  }

  async workOnce(queue = "default"): Promise<boolean> {
    const row = await this.reserveNext(queue);
    if (!row) return false;
    await this.processReserved(row);
    return true;
  }

  async workAll(queue = "default", maxJobs = 1_000): Promise<number> {
    let processed = 0;
    while (processed < maxJobs) {
      const didWork = await this.workOnce(queue);
      if (!didWork) break;
      processed++;
    }
    return processed;
  }

  async pendingCount(queue?: string): Promise<number> {
    const rows = queue
      ? await this.db.select({ id: this.jobsTable.id }).from(this.jobsTable).where(eq(this.jobsTable.queue, queue))
      : await this.db.select({ id: this.jobsTable.id }).from(this.jobsTable);
    return rows.length;
  }

  async listFailed(): Promise<FailedJobRecord[]> {
    return (await this.db
      .select()
      .from(this.failedJobsTable)
      .orderBy(asc(this.failedJobsTable.id))) as FailedJobRecord[];
  }

  async retryFailed(failedId: number): Promise<boolean> {
    const rows = (await this.db
      .select()
      .from(this.failedJobsTable)
      .where(eq(this.failedJobsTable.id, failedId))
      .limit(1)) as FailedJobRecord[];
    const failed = rows[0];
    if (!failed) return false;

    const envelope = JSON.parse(failed.payload) as QueuedJobEnvelope;
    await this.enqueueEnvelope({ ...envelope, attempt: 0 }, {});
    await this.db.delete(this.failedJobsTable).where(eq(this.failedJobsTable.id, failedId));
    return true;
  }

  async flushFailed(): Promise<void> {
    await this.db.delete(this.failedJobsTable);
  }

  private captureContext(): Record<string, unknown> | undefined {
    const ctx = this.getContext() as { context?: ContextStore } | undefined;
    const data = ctx?.context?.all();
    return data && Object.keys(data).length > 0 ? data : undefined;
  }

  private async enqueueJob<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    options: QueueDispatchOptions,
  ): Promise<void> {
    if (options.debounceKey && options.debounceWindow && this.cache) {
      const acquired = await this.cache.add(
        `queue_debounce:${options.debounceKey}`,
        true,
        options.debounceWindow,
      );
      if (!acquired) return;
    }

    await this.enqueueEnvelope(
      {
        uuid: randomHex(16),
        jobName: job.name,
        queue: options.queue ?? job.queue ?? "default",
        payload,
        tries: job.tries ?? 3,
        attempt: 0,
        context: this.captureContext(),
      },
      options,
    );
  }

  private async enqueueEnvelope(envelope: QueuedJobEnvelope, options: QueueDispatchOptions): Promise<void> {
    const nowMs = this.clock.now().getTime();
    const nowSec = Math.floor(nowMs / 1_000);
    const delayMs = options.delay?.milliseconds ?? 0;
    const availableAt = availableAtSeconds(nowMs, delayMs);

    await this.db.insert(this.jobsTable).values({
      queue: envelope.queue,
      payload: JSON.stringify(envelope),
      attempts: envelope.attempt,
      reservedAt: null,
      availableAt,
      createdAt: nowSec,
    });
  }

  private async recordFailure(rowId: number, envelope: QueuedJobEnvelope, err: unknown): Promise<void> {
    const exceptionText = err instanceof Error ? (err.stack ?? err.message) : String(err);
    await this.db.insert(this.failedJobsTable).values({
      uuid: envelope.uuid,
      queue: envelope.queue,
      payload: JSON.stringify(envelope),
      exception: exceptionText,
      failedAt: this.clock.unixSeconds(),
    });
    await this.db.delete(this.jobsTable).where(eq(this.jobsTable.id, rowId));
  }

  private async completeBatchStep(batchId: string, ctx: unknown): Promise<void> {
    const state = this.batches.get(batchId);
    if (!state || state.finished) return;
    state.remaining = Math.max(0, state.remaining - 1);
    if (state.remaining === 0) {
      state.finished = true;
      if (!state.failed && state.options.then) {
        await state.options.then(ctx, batchId);
      } else if (state.failed && state.options.catch) {
        await state.options.catch(ctx, state.firstError, batchId);
      }
      if (state.options.finally) {
        await state.options.finally(ctx, batchId);
      }
    }
  }

  private async failBatchStep(batchId: string, err: unknown, ctx: unknown): Promise<void> {
    const state = this.batches.get(batchId);
    if (!state || state.finished) return;
    state.failed = true;
    state.firstError ??= err;
    state.remaining = Math.max(0, state.remaining - 1);
    if (!state.options.allowFailures || state.remaining === 0) {
      state.finished = true;
      if (state.options.catch) {
        await state.options.catch(ctx, state.firstError, batchId);
      }
      if (state.options.finally) {
        await state.options.finally(ctx, batchId);
      }
    }
  }
}
