import {
  ContextStore,
  randomHex,
  runJobWithMiddleware,
  type CacheStore,
  type Clock,
  type HttpClient,
  type JobDefinition,
  type QueueBatchHandle,
  type QueueBatchOptions,
  type QueueBus,
  type QueueDispatchOptions,
  type QueueStep,
} from "@tamarak/laravel-ts-core";
import { availableAtSeconds, type BatchTrackerState, type QueuedJobEnvelope, type SerializedQueueStep } from "./envelope.js";

/** SQS caps `DelaySeconds` at 15 minutes; longer delays are carried in the envelope and served in hops. */
export const SQS_MAX_DELAY_SECONDS = 900;

/** Most early messages sent on again within one `workOnce()` before it reports an empty poll. */
const MAX_EARLY_HOPS_PER_POLL = 10;

export interface SqsMessage {
  readonly messageId: string;
  readonly receiptHandle: string;
  readonly body: string;
}

export interface SqsClientLike {
  sendMessage(body: string, options?: { readonly delaySeconds?: number }): Promise<string>;
  receiveMessages(options?: { readonly maxNumberOfMessages?: number }): Promise<SqsMessage[]>;
  deleteMessage(receiptHandle: string): Promise<void>;
}

/**
 * Portable AWS SQS JSON-protocol REST client backed by `HttpClient`
 * (compatible with custom SQS proxies, LocalStack, or pre-signed endpoints).
 */
export class FetchSqsClient implements SqsClientLike {
  constructor(
    private readonly options: {
      readonly queueUrl: string;
      readonly http: HttpClient;
      readonly headers?: Record<string, string>;
    },
  ) {}

  async sendMessage(body: string, opts: { readonly delaySeconds?: number } = {}): Promise<string> {
    const res = await this.request("AmazonSQS.SendMessage", {
      QueueUrl: this.options.queueUrl,
      MessageBody: body,
      ...(opts.delaySeconds && opts.delaySeconds > 0
        ? { DelaySeconds: Math.min(SQS_MAX_DELAY_SECONDS, Math.ceil(opts.delaySeconds)) }
        : {}),
    });
    return res.MessageId ?? randomHex(8);
  }

  async receiveMessages(opts: { readonly maxNumberOfMessages?: number } = {}): Promise<SqsMessage[]> {
    const res = await this.request("AmazonSQS.ReceiveMessage", {
      QueueUrl: this.options.queueUrl,
      MaxNumberOfMessages: opts.maxNumberOfMessages ?? 1,
    });
    const list = (res.Messages ?? []) as Array<{
      MessageId?: string;
      ReceiptHandle?: string;
      Body?: string;
    }>;
    return list
      .filter((m) => m.ReceiptHandle && m.Body)
      .map((m) => ({
        messageId: m.MessageId ?? randomHex(8),
        receiptHandle: m.ReceiptHandle!,
        body: m.Body!,
      }));
  }

  async deleteMessage(receiptHandle: string): Promise<void> {
    await this.request("AmazonSQS.DeleteMessage", {
      QueueUrl: this.options.queueUrl,
      ReceiptHandle: receiptHandle,
    });
  }

  private async request(target: string, body: Record<string, unknown>): Promise<Record<string, any>> {
    const res = await this.options.http
      .withHeaders({
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": target,
        ...(this.options.headers ?? {}),
      })
      .post(this.options.queueUrl, JSON.stringify(body));
    res.throw();
    return res.json<Record<string, any>>();
  }
}

export interface SqsQueueDriverOptions {
  readonly client: SqsClientLike;
  readonly clock: Clock;
  readonly getContext: (initialContext?: ContextStore) => unknown;
  readonly jobs?: readonly JobDefinition<any, any>[];
  readonly cache?: CacheStore;
}

/**
 * Portable AWS SQS QueueBus driver supporting delayed dispatch, retries, chains,
 * batches, debouncing, and dead-letter failure tracking.
 */
export class SqsQueueDriver implements QueueBus {
  private readonly registry = new Map<string, JobDefinition<any, any>>();
  private readonly batches = new Map<string, BatchTrackerState>();
  private readonly failed: Array<{ readonly envelope: QueuedJobEnvelope; readonly exception: string; readonly failedAt: number }> = [];
  private afterCommitQueue: Array<() => Promise<void>> = [];
  private transactionDepth = 0;

  constructor(private readonly options: SqsQueueDriverOptions) {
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
      for (const fn of pending) await fn();
    }
  }

  rollbackTransactionScope(): void {
    if (this.transactionDepth > 0) this.transactionDepth--;
    if (this.transactionDepth === 0) this.afterCommitQueue = [];
  }

  async dispatch<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    dispatchOptions: QueueDispatchOptions = {},
  ): Promise<void> {
    this.register(job);
    const afterCommit = dispatchOptions.afterCommit ?? job.afterCommit ?? false;
    if (afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(() => this.enqueueJob(job, payload, dispatchOptions));
      return;
    }
    await this.enqueueJob(job, payload, dispatchOptions);
  }

  async chain(steps: readonly QueueStep[], dispatchOptions: QueueDispatchOptions = {}): Promise<void> {
    if (steps.length === 0) return;
    for (const step of steps) this.register(step.job);
    const first = steps[0]!;
    const rest: SerializedQueueStep[] = steps.slice(1).map((s) => ({ jobName: s.job.name, payload: s.payload }));
    const run = () =>
      this.send(
        {
          uuid: randomHex(16),
          jobName: first.job.name,
          queue: dispatchOptions.queue ?? first.job.queue ?? "sqs",
          payload: first.payload,
          tries: first.job.tries ?? 3,
          attempt: 0,
          chain: rest,
        },
        dispatchOptions.delay?.milliseconds,
      );

    if (dispatchOptions.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(async () => { await run(); });
      return;
    }
    await run();
  }

  async batch(steps: readonly QueueStep[], batchOptions: QueueBatchOptions = {}): Promise<QueueBatchHandle> {
    const batchId = `sqs-batch-${randomHex(8)}`;
    for (const step of steps) this.register(step.job);
    const run = async () => {
      if (steps.length === 0) {
        const ctx = this.options.getContext();
        if (batchOptions.then) await batchOptions.then(ctx, batchId);
        if (batchOptions.finally) await batchOptions.finally(ctx, batchId);
        return;
      }
      this.batches.set(batchId, {
        batchId,
        remaining: steps.length,
        failed: false,
        finished: false,
        options: batchOptions,
      });
      for (const step of steps) {
        await this.send({
          uuid: randomHex(16),
          jobName: step.job.name,
          queue: batchOptions.queue ?? step.job.queue ?? "sqs",
          payload: step.payload,
          tries: step.job.tries ?? 3,
          attempt: 0,
          batchId,
        });
      }
    };
    if (batchOptions.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(run);
      return { batchId };
    }
    await run();
    return { batchId };
  }

  async workOnce(): Promise<boolean> {
    let msg: SqsMessage | undefined;
    let envelope!: QueuedJobEnvelope;
    for (let hops = 0; ; hops++) {
      msg = (await this.options.client.receiveMessages({ maxNumberOfMessages: 1 }))[0];
      if (!msg) return false;

      envelope = JSON.parse(msg.body) as QueuedJobEnvelope;
      const waitMs = this.remainingWaitMs(envelope);
      if (waitMs === 0) break;

      // Delayed past SQS's 15 minute limit and received early: send it on with the time that is left, then drop
      // this copy. Sending first means a failure in between leaves the message to reappear, never lose it.
      await this.send(envelope, waitMs);
      await this.options.client.deleteMessage(msg.receiptHandle);
      if (hops + 1 >= MAX_EARLY_HOPS_PER_POLL) return false;
    }

    const job = this.registry.get(envelope.jobName);
    if (!job) {
      this.failed.push({
        envelope,
        exception: `Unregistered job "${envelope.jobName}".`,
        failedAt: this.options.clock.unixSeconds(),
      });
      await this.options.client.deleteMessage(msg.receiptHandle);
      return true;
    }

    const attempt = (envelope.attempt ?? 0) + 1;
    const restored = envelope.context ? new ContextStore(envelope.context) : new ContextStore();
    const ctx = this.options.getContext(restored);

    try {
      await runJobWithMiddleware(ctx, job, envelope.payload);
      await this.options.client.deleteMessage(msg.receiptHandle);

      if (envelope.chain && envelope.chain.length > 0) {
        const [nextStep, ...rest] = envelope.chain;
        if (nextStep) {
          const nextJob = this.registry.get(nextStep.jobName);
          await this.send({
            uuid: randomHex(16),
            jobName: nextStep.jobName,
            queue: nextJob?.queue ?? envelope.queue,
            payload: nextStep.payload,
            tries: nextJob?.tries ?? 3,
            attempt: 0,
            chain: rest,
          });
        }
      }

      if (envelope.batchId) {
        const b = this.batches.get(envelope.batchId);
        if (b && !b.finished) {
          b.remaining = Math.max(0, b.remaining - 1);
          if (b.remaining === 0) {
            b.finished = true;
            if (!b.failed && b.options.then) await b.options.then(ctx, envelope.batchId);
            if (b.options.finally) await b.options.finally(ctx, envelope.batchId);
          }
        }
      }
    } catch (err) {
      const maxTries = Math.max(1, envelope.tries ?? job.tries ?? 1);
      await this.options.client.deleteMessage(msg.receiptHandle);
      if (attempt < maxTries) {
        await this.send({ ...envelope, attempt });
      } else {
        this.failed.push({
          envelope: { ...envelope, attempt },
          exception: err instanceof Error ? err.message : String(err),
          failedAt: this.options.clock.unixSeconds(),
        });
      }
    }

    return true;
  }

  async workAll(maxJobs = 1_000): Promise<number> {
    let processed = 0;
    while (processed < maxJobs) {
      if (!(await this.workOnce())) break;
      processed++;
    }
    return processed;
  }

  listFailed() {
    return [...this.failed];
  }

  private async enqueueJob<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    dispatchOptions: QueueDispatchOptions,
  ): Promise<void> {
    if (dispatchOptions.debounceKey && dispatchOptions.debounceWindow && this.options.cache) {
      const ok = await this.options.cache.add(
        `queue_debounce:${dispatchOptions.debounceKey}`,
        true,
        dispatchOptions.debounceWindow,
      );
      if (!ok) return;
    }
    await this.send(
      {
        uuid: randomHex(16),
        jobName: job.name,
        queue: dispatchOptions.queue ?? job.queue ?? "sqs",
        payload,
        tries: job.tries ?? 3,
        attempt: 0,
      },
      dispatchOptions.delay?.milliseconds,
    );
  }

  /**
   * Sends `envelope`, hidden for `delayMs`. SQS delays whole seconds and at most 15 minutes, so the delay is rounded
   * up (never early), and a longer one is capped with the intended `availableAt` stored in the envelope; an envelope
   * that already has one keeps it through every hop.
   */
  private async send(envelope: QueuedJobEnvelope, delayMs = 0): Promise<void> {
    const seconds = delayMs > 0 ? Math.ceil(delayMs / 1_000) : 0;
    const body =
      seconds > SQS_MAX_DELAY_SECONDS && !envelope.availableAt
        ? { ...envelope, availableAt: availableAtSeconds(this.options.clock.now().getTime(), delayMs) }
        : envelope;
    await this.options.client.sendMessage(
      JSON.stringify(body),
      seconds > 0 ? { delaySeconds: Math.min(seconds, SQS_MAX_DELAY_SECONDS) } : undefined,
    );
  }

  /** Milliseconds until the envelope's `availableAt`, or `0` when it has none or it has passed. */
  private remainingWaitMs(envelope: QueuedJobEnvelope): number {
    if (!envelope.availableAt || envelope.availableAt <= 0) return 0;
    return Math.max(0, envelope.availableAt * 1_000 - this.options.clock.now().getTime());
  }
}
