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
  type RedisClientLike,
} from "@tamarak/laravel-ts-core";
import { availableAtSeconds, type BatchTrackerState, type QueuedJobEnvelope, type SerializedQueueStep } from "./envelope.js";

export interface RedisQueueDriverOptions {
  readonly client: RedisClientLike;
  readonly clock: Clock;
  readonly getContext: (initialContext?: ContextStore) => unknown;
  readonly jobs?: readonly JobDefinition<any, any>[];
  readonly cache?: CacheStore;
  readonly prefix?: string;
}

/**
 * Portable Redis QueueBus driver using `RedisClientLike` (`rpush`, `lpop`, `zadd`, `zrangebyscore`, `zrem`).
 */
export class RedisQueueDriver implements QueueBus {
  private readonly client: RedisClientLike;
  private readonly clock: Clock;
  private readonly getContext: (initialContext?: ContextStore) => unknown;
  private readonly cache?: CacheStore;
  private readonly prefix: string;
  private readonly registry = new Map<string, JobDefinition<any, any>>();
  private readonly batches = new Map<string, BatchTrackerState>();
  private afterCommitQueue: Array<() => Promise<void>> = [];
  private transactionDepth = 0;

  constructor(options: RedisQueueDriverOptions) {
    this.client = options.client;
    this.clock = options.clock;
    this.getContext = options.getContext;
    this.cache = options.cache;
    this.prefix = options.prefix ?? "laravel_queue:";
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
    if (steps.length === 0) return;
    for (const step of steps) this.register(step.job);
    const first = steps[0]!;
    const rest: SerializedQueueStep[] = steps.slice(1).map((s) => ({
      jobName: s.job.name,
      payload: s.payload,
    }));
    const run = () =>
      this.enqueueEnvelope(
        {
          uuid: randomHex(16),
          jobName: first.job.name,
          queue: options.queue ?? first.job.queue ?? "default",
          payload: first.payload,
          tries: first.job.tries ?? 3,
          attempt: 0,
          chain: rest,
        },
        options,
      );
    if (options.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(run);
      return;
    }
    await run();
  }

  async batch(steps: readonly QueueStep[], options: QueueBatchOptions = {}): Promise<QueueBatchHandle> {
    const batchId = `redis-batch-${randomHex(8)}`;
    for (const step of steps) this.register(step.job);
    const run = async () => {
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
            batchId,
          },
          options,
        );
      }
    };
    if (options.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(run);
      return { batchId };
    }
    await run();
    return { batchId };
  }

  async workOnce(queue = "default"): Promise<boolean> {
    await this.migrateDueDelayed(queue);
    const raw = await this.client.lpop?.(this.readyKey(queue));
    if (!raw) return false;

    const envelope = JSON.parse(raw) as QueuedJobEnvelope;
    const job = this.registry.get(envelope.jobName);
    if (!job) {
      await this.pushFailed(envelope, new Error(`Unregistered job "${envelope.jobName}".`));
      return true;
    }

    const attempt = (envelope.attempt ?? 0) + 1;
    const restoredContext = envelope.context ? new ContextStore(envelope.context) : new ContextStore();
    const ctx = this.getContext(restoredContext);

    try {
      await runJobWithMiddleware(ctx, job, envelope.payload);
      if (envelope.chain && envelope.chain.length > 0) {
        const [nextStep, ...remainingChain] = envelope.chain;
        if (nextStep) {
          const nextJob = this.registry.get(nextStep.jobName);
          await this.enqueueEnvelope(
            {
              uuid: randomHex(16),
              jobName: nextStep.jobName,
              queue: nextJob?.queue ?? envelope.queue,
              payload: nextStep.payload,
              tries: nextJob?.tries ?? 3,
              attempt: 0,
              chain: remainingChain,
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
        const retryAtSec = availableAtSeconds(this.clock.now().getTime(), backoffMs);
        const updated = JSON.stringify({ ...envelope, attempt });
        if (backoffMs > 0 && this.client.zadd) {
          await this.client.zadd(this.delayedKey(envelope.queue), retryAtSec, updated);
        } else {
          await this.client.rpush?.(this.readyKey(envelope.queue), updated);
        }
      } else {
        await this.pushFailed({ ...envelope, attempt }, err);
        if (envelope.batchId) {
          await this.failBatchStep(envelope.batchId, err, ctx);
        }
      }
    }

    return true;
  }

  async workAll(queue = "default", maxJobs = 1_000): Promise<number> {
    let count = 0;
    while (count < maxJobs) {
      if (!(await this.workOnce(queue))) break;
      count++;
    }
    return count;
  }

  async listFailed(): Promise<Array<{ envelope: QueuedJobEnvelope; exception: string; failedAt: number }>> {
    const items = (await this.client.lrange?.(`${this.prefix}failed`, 0, -1)) ?? [];
    return items.map((item) => JSON.parse(item));
  }

  private readyKey(queue: string): string {
    return `${this.prefix}queues:${queue}`;
  }

  private delayedKey(queue: string): string {
    return `${this.prefix}delayed:${queue}`;
  }

  private async migrateDueDelayed(queue: string): Promise<void> {
    if (!this.client.zrangebyscore || !this.client.zrem || !this.client.rpush) return;
    const nowSec = this.clock.unixSeconds();
    const due = await this.client.zrangebyscore(this.delayedKey(queue), 0, nowSec);
    for (const raw of due) {
      const removed = await this.client.zrem(this.delayedKey(queue), raw);
      if (removed > 0) {
        await this.client.rpush(this.readyKey(queue), raw);
      }
    }
  }

  private async enqueueJob<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    options: QueueDispatchOptions,
  ): Promise<void> {
    if (options.debounceKey && options.debounceWindow && this.cache) {
      const ok = await this.cache.add(`queue_debounce:${options.debounceKey}`, true, options.debounceWindow);
      if (!ok) return;
    }
    await this.enqueueEnvelope(
      {
        uuid: randomHex(16),
        jobName: job.name,
        queue: options.queue ?? job.queue ?? "default",
        payload,
        tries: job.tries ?? 3,
        attempt: 0,
      },
      options,
    );
  }

  private async enqueueEnvelope(envelope: QueuedJobEnvelope, options: QueueDispatchOptions): Promise<void> {
    const raw = JSON.stringify(envelope);
    const delayMs = options.delay?.milliseconds ?? 0;
    if (delayMs > 0 && this.client.zadd) {
      const availableAt = availableAtSeconds(this.clock.now().getTime(), delayMs);
      await this.client.zadd(this.delayedKey(envelope.queue), availableAt, raw);
      return;
    }
    if (!this.client.rpush) {
      throw new Error("RedisClientLike implementation must provide rpush().");
    }
    await this.client.rpush(this.readyKey(envelope.queue), raw);
  }

  private async pushFailed(envelope: QueuedJobEnvelope, err: unknown): Promise<void> {
    const entry = JSON.stringify({
      envelope,
      exception: err instanceof Error ? err.message : String(err),
      failedAt: this.clock.unixSeconds(),
    });
    await this.client.rpush?.(`${this.prefix}failed`, entry);
  }

  private async completeBatchStep(batchId: string, ctx: unknown): Promise<void> {
    const state = this.batches.get(batchId);
    if (!state || state.finished) return;
    state.remaining = Math.max(0, state.remaining - 1);
    if (state.remaining === 0) {
      state.finished = true;
      if (!state.failed && state.options.then) await state.options.then(ctx, batchId);
      if (state.failed && state.options.catch) await state.options.catch(ctx, state.firstError, batchId);
      if (state.options.finally) await state.options.finally(ctx, batchId);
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
      if (state.options.catch) await state.options.catch(ctx, state.firstError, batchId);
      if (state.options.finally) await state.options.finally(ctx, batchId);
    }
  }
}
