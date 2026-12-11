import type { CacheStore } from "./cache.js";
import type { Clock, Duration } from "./clock.js";
import type { RateLimiter } from "./rate-limiter.js";

export type JobMiddleware<TCtx = any> = (
  ctx: TCtx,
  job: JobDefinition<any, TCtx>,
  payload: unknown,
  next: () => Promise<void>,
) => Promise<void>;

export interface JobDefinition<TPayload = unknown, TCtx = any> {
  readonly kind: "job";
  readonly name: string;
  readonly queue?: string;
  readonly tries?: number;
  readonly backoff?: Duration | readonly Duration[] | ((attempt: number) => Duration);
  readonly middleware?: readonly JobMiddleware<TCtx>[];
  readonly afterCommit?: boolean;
  readonly handle: (ctx: TCtx, payload: TPayload) => Promise<void> | void;
}

export function defineJob<TPayload, TCtx = any>(config: {
  name: string;
  queue?: string;
  tries?: number;
  backoff?: Duration | readonly Duration[] | ((attempt: number) => Duration);
  middleware?: readonly JobMiddleware<TCtx>[];
  afterCommit?: boolean;
  handle: (ctx: TCtx, payload: TPayload) => Promise<void> | void;
}): JobDefinition<TPayload, TCtx> {
  return {
    kind: "job",
    name: config.name,
    queue: config.queue ?? "default",
    tries: config.tries ?? 3,
    backoff: config.backoff,
    middleware: config.middleware,
    afterCommit: config.afterCommit,
    handle: config.handle,
  };
}

export class JobSkippedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobSkippedError";
  }
}

export function withoutOverlapping<TCtx extends { cache: CacheStore } = any>(
  keyFn: (payload: any) => string,
  ttl: Duration,
): JobMiddleware<TCtx> {
  return async (ctx, job, payload, next) => {
    const lock = ctx.cache.lock(`job_overlap:${job.name}:${keyFn(payload)}`, ttl);
    if (!(await lock.acquire())) {
      return;
    }
    try {
      await next();
    } finally {
      await lock.release();
    }
  };
}

export function rateLimited<TCtx extends { rateLimiter: RateLimiter } = any>(
  limiterName: string,
  keyFn: (payload: any) => string = () => "global",
): JobMiddleware<TCtx> {
  return async (ctx, job, payload, next) => {
    const resolver = ctx.rateLimiter.getNamed(limiterName);
    if (resolver) {
      const rule = resolver(ctx);
      const result = ctx.rateLimiter.attempt(`${job.name}:${rule.key ?? keyFn(payload)}`, rule.limit, rule.window);
      if (!result.allowed) {
        throw new Error(`Job [${job.name}] rate-limited by [${limiterName}]; retry after ${result.retryAfterSeconds}s.`);
      }
    }
    await next();
  };
}

export interface QueueDispatchOptions {
  readonly queue?: string;
  readonly delay?: Duration;
  readonly afterCommit?: boolean;
  readonly debounceKey?: string;
  readonly debounceWindow?: Duration;
}

export interface QueueStep<TPayload = any, TCtx = any> {
  readonly job: JobDefinition<TPayload, TCtx>;
  readonly payload: TPayload;
}

export interface QueueBatchOptions<TCtx = any> extends QueueDispatchOptions {
  readonly name?: string;
  readonly allowFailures?: boolean;
  readonly then?: (ctx: TCtx, batchId: string) => Promise<void> | void;
  readonly catch?: (ctx: TCtx, error: unknown, batchId: string) => Promise<void> | void;
  readonly finally?: (ctx: TCtx, batchId: string) => Promise<void> | void;
}

export interface QueueBatchHandle {
  readonly batchId: string;
}

export interface DispatchedJob<TPayload = any> {
  readonly job: JobDefinition<TPayload, any>;
  readonly payload: TPayload;
  readonly queue: string;
  readonly options?: QueueDispatchOptions;
}

export interface DispatchedChain {
  readonly steps: readonly QueueStep[];
  readonly options?: QueueDispatchOptions;
}

export interface DispatchedBatch {
  readonly batchId: string;
  readonly steps: readonly QueueStep[];
  readonly options?: QueueBatchOptions;
}

export interface QueueBus {
  dispatch<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    options?: QueueDispatchOptions,
  ): Promise<void>;
  chain(steps: readonly QueueStep[], options?: QueueDispatchOptions): Promise<void>;
  batch(steps: readonly QueueStep[], options?: QueueBatchOptions): Promise<QueueBatchHandle>;
  beginTransactionScope?(): void;
  commitTransactionScope?(): Promise<void>;
  rollbackTransactionScope?(): void;
}

export async function runJobWithMiddleware<TPayload, TCtx>(
  ctx: TCtx,
  job: JobDefinition<TPayload, TCtx>,
  payload: TPayload,
): Promise<void> {
  const mws = job.middleware ?? [];
  let index = 0;
  const runNext = async (): Promise<void> => {
    if (index < mws.length) {
      const mw = mws[index++]!;
      await mw(ctx, job, payload, runNext);
      return;
    }
    await job.handle(ctx, payload);
  };
  await runNext();
}

export function resolveJobBackoffMs(job: JobDefinition<any, any>, attempt: number): number {
  const backoff = job.backoff;
  if (!backoff) return 0;
  if (typeof backoff === "function") {
    return Math.max(0, backoff(attempt).milliseconds);
  }
  if (Array.isArray(backoff)) {
    const picked = backoff[Math.min(Math.max(0, attempt - 1), backoff.length - 1)] as Duration | undefined;
    return Math.max(0, picked?.milliseconds ?? 0);
  }
  return Math.max(0, (backoff as Duration).milliseconds);
}

export class SyncQueueBus implements QueueBus {
  private afterCommitQueue: Array<() => Promise<void>> = [];
  private transactionDepth = 0;
  private batchCounter = 0;

  constructor(private readonly getContext: () => unknown) {}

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
    const afterCommit = options.afterCommit ?? job.afterCommit ?? false;
    if (afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(() => this.executeWithRetries(job, payload));
      return;
    }
    await this.executeWithRetries(job, payload);
  }

  async chain(steps: readonly QueueStep[], options: QueueDispatchOptions = {}): Promise<void> {
    const runChain = async () => {
      for (const step of steps) {
        await this.executeWithRetries(step.job, step.payload);
      }
    };
    if (options.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(runChain);
      return;
    }
    await runChain();
  }

  async batch(steps: readonly QueueStep[], options: QueueBatchOptions = {}): Promise<QueueBatchHandle> {
    const batchId = `sync-batch-${++this.batchCounter}`;
    const runBatch = async () => {
      const ctx = this.getContext();
      let failed = false;
      let firstError: unknown;
      for (const step of steps) {
        try {
          await this.executeWithRetries(step.job, step.payload);
        } catch (err) {
          failed = true;
          firstError ??= err;
          if (!options.allowFailures) {
            if (options.catch) await options.catch(ctx, err, batchId);
            if (options.finally) await options.finally(ctx, batchId);
            throw err;
          }
        }
      }
      if (failed && options.catch) {
        await options.catch(ctx, firstError, batchId);
      } else if (!failed && options.then) {
        await options.then(ctx, batchId);
      }
      if (options.finally) {
        await options.finally(ctx, batchId);
      }
    };

    if (options.afterCommit && this.transactionDepth > 0) {
      this.afterCommitQueue.push(runBatch);
      return { batchId };
    }
    await runBatch();
    return { batchId };
  }

  private async executeWithRetries<TPayload>(job: JobDefinition<TPayload, any>, payload: TPayload): Promise<void> {
    const maxTries = Math.max(1, job.tries ?? 1);
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      try {
        await runJobWithMiddleware(this.getContext(), job, payload);
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }
}

export class FakeQueue implements QueueBus {
  readonly pushed: DispatchedJob[] = [];
  readonly chains: DispatchedChain[] = [];
  readonly batches: DispatchedBatch[] = [];
  private batchCounter = 0;

  async dispatch<TPayload>(
    job: JobDefinition<TPayload, any>,
    payload: TPayload,
    options?: QueueDispatchOptions,
  ): Promise<void> {
    this.pushed.push({
      job,
      payload,
      queue: options?.queue ?? job.queue ?? "default",
      options,
    });
  }

  async chain(steps: readonly QueueStep[], options?: QueueDispatchOptions): Promise<void> {
    this.chains.push({ steps, options });
  }

  async batch(steps: readonly QueueStep[], options?: QueueBatchOptions): Promise<QueueBatchHandle> {
    const batchId = `fake-batch-${++this.batchCounter}`;
    this.batches.push({ batchId, steps, options });
    return { batchId };
  }

  assertPushed<TPayload>(
    job: JobDefinition<TPayload, any>,
    predicate?: (payload: TPayload) => boolean,
  ): void {
    const matches = this.pushed.filter(
      (entry) => entry.job.name === job.name && (!predicate || predicate(entry.payload as TPayload)),
    );
    if (matches.length === 0) {
      throw new Error(`Expected job [${job.name}] to be pushed, but matching dispatch was not found.`);
    }
  }

  assertPushedOn<TPayload>(
    queue: string,
    job: JobDefinition<TPayload, any>,
    predicate?: (payload: TPayload) => boolean,
  ): void {
    const matches = this.pushed.filter(
      (entry) =>
        entry.queue === queue &&
        entry.job.name === job.name &&
        (!predicate || predicate(entry.payload as TPayload)),
    );
    if (matches.length === 0) {
      throw new Error(`Expected job [${job.name}] to be pushed onto queue [${queue}].`);
    }
  }

  assertPushedCount(job: JobDefinition<any, any>, expected: number): void {
    const count = this.pushed.filter((entry) => entry.job.name === job.name).length;
    if (count !== expected) {
      throw new Error(`Expected job [${job.name}] to be pushed ${expected} time(s), got ${count}.`);
    }
  }

  assertChained(expectedJobs: readonly JobDefinition<any, any>[]): void {
    const targetNames = expectedJobs.map((j) => j.name);
    const matched = this.chains.some(
      (chain) =>
        chain.steps.length === targetNames.length &&
        chain.steps.every((step, idx) => step.job.name === targetNames[idx]),
    );
    if (!matched) {
      throw new Error(`Expected job chain [${targetNames.join(" -> ")}] to be dispatched.`);
    }
  }

  assertBatched(predicate?: (batch: DispatchedBatch) => boolean): void {
    const matched = this.batches.some((b) => !predicate || predicate(b));
    if (!matched) {
      throw new Error("Expected matching job batch to be dispatched.");
    }
  }

  assertNothingPushed(): void {
    if (this.pushed.length > 0 || this.chains.length > 0 || this.batches.length > 0) {
      const names = this.pushed.map((entry) => entry.job.name).join(", ");
      throw new Error(
        `Expected no jobs to be pushed, but found pushed=[${names}], chains=${this.chains.length}, batches=${this.batches.length}.`,
      );
    }
  }
}

export interface EventDefinition<TPayload = unknown> {
  readonly kind: "event";
  readonly name: string;
  readonly __payload?: TPayload;
}

export function defineEvent<TPayload>(name: string): EventDefinition<TPayload> {
  return { kind: "event", name };
}

export interface ListenerDefinition<TPayload = unknown, TCtx = any> {
  readonly kind: "listener";
  readonly event: EventDefinition<TPayload>;
  readonly queued?: boolean;
  readonly queue?: string;
  readonly tries?: number;
  readonly handle: (ctx: TCtx, payload: TPayload) => Promise<void> | void;
}

export function defineListener<TPayload, TCtx = any>(
  event: EventDefinition<TPayload>,
  handleOrConfig:
    | ((ctx: TCtx, payload: TPayload) => Promise<void> | void)
    | {
        readonly queued?: boolean;
        readonly queue?: string;
        readonly tries?: number;
        readonly handle: (ctx: TCtx, payload: TPayload) => Promise<void> | void;
      },
): ListenerDefinition<TPayload, TCtx> {
  if (typeof handleOrConfig === "function") {
    return { kind: "listener", event, handle: handleOrConfig };
  }
  return {
    kind: "listener",
    event,
    queued: handleOrConfig.queued,
    queue: handleOrConfig.queue,
    tries: handleOrConfig.tries,
    handle: handleOrConfig.handle,
  };
}

export interface DispatchedEvent<TPayload = any> {
  readonly event: EventDefinition<TPayload>;
  readonly payload: TPayload;
}

export interface EventBus {
  dispatch<TPayload>(event: EventDefinition<TPayload>, payload: TPayload): Promise<void>;
  dispatchAfterCommit<TPayload>(event: EventDefinition<TPayload>, payload: TPayload): Promise<void>;
  beginTransactionScope?(): void;
  commitTransactionScope?(): Promise<void>;
  rollbackTransactionScope?(): void;
}

export class FakeEvents implements EventBus {
  readonly dispatched: DispatchedEvent[] = [];

  async dispatch<TPayload>(event: EventDefinition<TPayload>, payload: TPayload): Promise<void> {
    this.dispatched.push({ event, payload });
  }

  async dispatchAfterCommit<TPayload>(event: EventDefinition<TPayload>, payload: TPayload): Promise<void> {
    this.dispatched.push({ event, payload });
  }

  assertDispatched<TPayload>(
    event: EventDefinition<TPayload>,
    predicate?: (payload: TPayload) => boolean,
  ): void {
    const matches = this.dispatched.filter(
      (entry) => entry.event.name === event.name && (!predicate || predicate(entry.payload as TPayload)),
    );
    if (matches.length === 0) {
      throw new Error(`Expected event [${event.name}] to be dispatched.`);
    }
  }

  assertNothingDispatched(): void {
    if (this.dispatched.length > 0) {
      throw new Error(
        `Expected no events to be dispatched, but found: ${this.dispatched.map((e) => e.event.name).join(", ")}`,
      );
    }
  }
}

export interface MailableMessage {
  readonly to: readonly string[];
  readonly from?: string;
  readonly replyTo?: string;
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly subject: string;
  readonly html: string;
  readonly text?: string;
}

export interface MailableDefinition<TPayload = unknown> {
  readonly kind: "mailable";
  readonly name: string;
  readonly build: (payload: TPayload) => MailableMessage;
}

export function defineMailable<TPayload>(config: {
  name: string;
  build: (payload: TPayload) => MailableMessage;
}): MailableDefinition<TPayload> {
  return {
    kind: "mailable",
    name: config.name,
    build: config.build,
  };
}

export function renderTemplate(template: string, vars: Record<string, string | number | boolean | null | undefined>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    const val = vars[key];
    return val === undefined || val === null ? "" : escapeHtml(String(val));
  });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface SentMailRecord {
  readonly mailable: MailableDefinition<any>;
  readonly payload: unknown;
  readonly message: MailableMessage;
  readonly queued: boolean;
}

export interface MailBus {
  send<TPayload>(mailable: MailableDefinition<TPayload>, payload: TPayload): Promise<void>;
  queue<TPayload>(mailable: MailableDefinition<TPayload>, payload: TPayload): Promise<void>;
}

export class NoopMailBus implements MailBus {
  async send(): Promise<void> {}
  async queue(): Promise<void> {}
}

export class FakeMail implements MailBus {
  readonly messages: SentMailRecord[] = [];

  async send<TPayload>(mailable: MailableDefinition<TPayload>, payload: TPayload): Promise<void> {
    this.messages.push({ mailable, payload, message: mailable.build(payload), queued: false });
  }

  async queue<TPayload>(mailable: MailableDefinition<TPayload>, payload: TPayload): Promise<void> {
    this.messages.push({ mailable, payload, message: mailable.build(payload), queued: true });
  }

  assertSent<TPayload>(
    mailable: MailableDefinition<TPayload>,
    predicate?: (entry: { payload: TPayload; message: MailableMessage; hasTo(email: string): boolean }) => boolean,
  ): void {
    const matches = this.messages.filter((entry) => {
      if (entry.mailable.name !== mailable.name) return false;
      if (!predicate) return true;
      return predicate({
        payload: entry.payload as TPayload,
        message: entry.message,
        hasTo: (email: string) => entry.message.to.includes(email),
      });
    });
    if (matches.length === 0) {
      throw new Error(`Expected mailable [${mailable.name}] to be sent.`);
    }
  }

  assertQueued<TPayload>(
    mailable: MailableDefinition<TPayload>,
    predicate?: (entry: { payload: TPayload; message: MailableMessage; hasTo(email: string): boolean }) => boolean,
  ): void {
    const matches = this.messages.filter((entry) => {
      if (!entry.queued || entry.mailable.name !== mailable.name) return false;
      if (!predicate) return true;
      return predicate({
        payload: entry.payload as TPayload,
        message: entry.message,
        hasTo: (email: string) => entry.message.to.includes(email),
      });
    });
    if (matches.length === 0) {
      throw new Error(`Expected mailable [${mailable.name}] to be queued.`);
    }
  }

  assertNothingSent(): void {
    if (this.messages.length > 0) {
      throw new Error(`Expected no mail to be sent/queued, but found ${this.messages.length}.`);
    }
  }
}

export class RuntimeEventBus implements EventBus {
  private afterCommitQueue: Array<() => Promise<void>> = [];
  private transactionDepth = 0;

  constructor(
    private readonly listeners: readonly ListenerDefinition<any, any>[],
    private readonly getContext: () => unknown,
    private readonly getQueue?: () => QueueBus,
  ) {}

  async dispatch<TPayload>(event: EventDefinition<TPayload>, payload: TPayload): Promise<void> {
    for (let idx = 0; idx < this.listeners.length; idx++) {
      const listener = this.listeners[idx]!;
      if (listener.event.name !== event.name) continue;
      if (listener.queued && this.getQueue) {
        const job = defineJob<TPayload, any>({
          name: `listener:${event.name}:${idx}`,
          queue: listener.queue ?? "default",
          tries: listener.tries ?? 3,
          handle: listener.handle,
        });
        await this.getQueue().dispatch(job, payload);
      } else {
        await listener.handle(this.getContext(), payload);
      }
    }
  }

  async dispatchAfterCommit<TPayload>(event: EventDefinition<TPayload>, payload: TPayload): Promise<void> {
    if (this.transactionDepth === 0) {
      await this.dispatch(event, payload);
      return;
    }
    this.afterCommitQueue.push(() => this.dispatch(event, payload));
  }

  beginTransactionScope(): void {
    this.transactionDepth++;
  }

  async commitTransactionScope(): Promise<void> {
    if (this.transactionDepth > 0) this.transactionDepth--;
    if (this.transactionDepth === 0 && this.afterCommitQueue.length > 0) {
      const pending = this.afterCommitQueue;
      this.afterCommitQueue = [];
      for (const run of pending) {
        await run();
      }
    }
  }

  rollbackTransactionScope(): void {
    if (this.transactionDepth > 0) this.transactionDepth--;
    if (this.transactionDepth === 0) {
      this.afterCommitQueue = [];
    }
  }
}

export function listenerJobDefinitions(
  listeners: readonly ListenerDefinition<any, any>[],
): JobDefinition<any, any>[] {
  const jobs: JobDefinition<any, any>[] = [];
  for (let idx = 0; idx < listeners.length; idx++) {
    const listener = listeners[idx]!;
    if (listener.queued) {
      jobs.push(
        defineJob({
          name: `listener:${listener.event.name}:${idx}`,
          queue: listener.queue ?? "default",
          tries: listener.tries ?? 3,
          handle: listener.handle,
        }),
      );
    }
  }
  return jobs;
}

// ============================================================================
// Tier 2 Portable Contracts (Notifications, Storage, Workflows)
// ============================================================================

export type NotificationChannel = "mail" | "database" | "slack" | "sms";

export interface Notifiable {
  readonly id?: string | number;
  readonly email?: string;
  readonly phone?: string;
  readonly type?: string;
  routeNotificationFor?(channel: NotificationChannel | string): unknown;
}

export interface SlackMessage {
  readonly text: string;
  readonly channel?: string;
  readonly username?: string;
  readonly blocks?: readonly unknown[];
}

export interface SmsMessage {
  readonly to?: string;
  readonly text: string;
  readonly from?: string;
}

export interface SlackChannelDriver {
  send(webhookUrl: string | undefined, message: SlackMessage): Promise<void>;
}

export interface SmsChannelDriver {
  send(to: string, message: SmsMessage): Promise<void>;
}

export interface NotificationDefinition<TPayload = unknown, TNotifiable extends Notifiable = Notifiable> {
  readonly kind: "notification";
  readonly name: string;
  readonly via: (notifiable: TNotifiable, payload: TPayload) => readonly NotificationChannel[];
  readonly toMail?: (notifiable: TNotifiable, payload: TPayload) => MailableMessage;
  readonly toDatabase?: (notifiable: TNotifiable, payload: TPayload) => Record<string, unknown>;
  readonly toSlack?: (notifiable: TNotifiable, payload: TPayload) => SlackMessage;
  readonly toSms?: (notifiable: TNotifiable, payload: TPayload) => SmsMessage;
}

export interface StoredNotificationRecord {
  readonly id: string;
  readonly notifiableType: string;
  readonly notifiableId: string;
  readonly type: string;
  readonly data: Record<string, unknown>;
  readonly readAt: number | null;
  readonly createdAt: number;
}

export interface NotificationStore {
  store(record: StoredNotificationRecord): Promise<void>;
  forNotifiable(notifiableType: string, notifiableId: string): Promise<StoredNotificationRecord[]>;
  markAsRead(id: string, readAtMs: number): Promise<void>;
}

export interface NotificationBus {
  send<TPayload, TNotifiable extends Notifiable = Notifiable>(
    notifiable: TNotifiable | readonly TNotifiable[],
    notification: NotificationDefinition<TPayload, TNotifiable>,
    payload: TPayload,
  ): Promise<void>;
}

export class NoopNotificationBus implements NotificationBus {
  async send(): Promise<void> {}
}

export interface StoragePutOptions {
  readonly contentType?: string;
}

export interface StorageStat {
  readonly size: number;
  readonly contentType?: string;
  readonly lastModified?: Date;
}

export interface StorageDisk {
  readonly name: string;
  put(path: string, data: string | Uint8Array, options?: StoragePutOptions): Promise<void>;
  get(path: string): Promise<Uint8Array | null>;
  getText(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  delete(path: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
  temporaryUrl(path: string, expiresIn: Duration): Promise<string>;
  stat?(path: string): Promise<StorageStat | null>;
  deleteDirectory?(path: string): Promise<boolean>;
}

export interface StorageManager {
  disk(name?: string): StorageDisk;
  register(name: string, disk: StorageDisk): this;
  put(path: string, data: string | Uint8Array, options?: StoragePutOptions): Promise<void>;
  get(path: string): Promise<Uint8Array | null>;
  getText(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  delete(path: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
  temporaryUrl(path: string, expiresIn: Duration): Promise<string>;
  stat?(path: string): Promise<StorageStat | null>;
  deleteDirectory?(path: string): Promise<boolean>;
}

export class UnconfiguredStorageManager implements StorageManager {
  private readonly disks = new Map<string, StorageDisk>();
  private defaultDiskName = "local";

  register(name: string, disk: StorageDisk): this {
    this.disks.set(name, disk);
    return this;
  }

  disk(name = this.defaultDiskName): StorageDisk {
    const found = this.disks.get(name);
    if (!found) {
      throw new Error(`Storage disk [${name}] is not configured.`);
    }
    return found;
  }

  put(path: string, data: string | Uint8Array, options?: StoragePutOptions) {
    return this.disk().put(path, data, options);
  }
  get(path: string) {
    return this.disk().get(path);
  }
  getText(path: string) {
    return this.disk().getText(path);
  }
  exists(path: string) {
    return this.disk().exists(path);
  }
  delete(path: string) {
    return this.disk().delete(path);
  }
  list(prefix?: string) {
    return this.disk().list(prefix);
  }
  temporaryUrl(path: string, expiresIn: Duration) {
    return this.disk().temporaryUrl(path, expiresIn);
  }
  stat(path: string) {
    return this.disk().stat?.(path) ?? Promise.resolve(null);
  }
  deleteDirectory(path: string) {
    return this.disk().deleteDirectory?.(path) ?? Promise.resolve(false);
  }
}

export type WorkflowStatus = "running" | "suspended" | "completed" | "failed";

export interface WaitForSignalResult<TPayload = unknown> {
  readonly timedOut: boolean;
  readonly payload: TPayload | undefined;
}

export interface WorkflowRunContext<TCtx = any> {
  readonly workflowId: string;
  readonly app: TCtx;
  readonly clock: Clock;
  step<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  do<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  sleep(id: string, duration: Duration): Promise<void>;
  waitForSignal<TPayload = unknown>(
    id: string,
    signalName: string,
    options?: { readonly timeout?: Duration },
  ): Promise<WaitForSignalResult<TPayload>>;
}

export interface WorkflowDefinition<TInput = any, TOutput = any, TCtx = any> {
  readonly kind: "workflow";
  readonly name: string;
  readonly version?: number;
  readonly run: (run: WorkflowRunContext<TCtx>, input: TInput) => Promise<TOutput>;
}

export interface WorkflowInstance<TOutput = unknown> {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly status: WorkflowStatus;
  readonly output?: TOutput;
  readonly error?: string;
  readonly waitingForSignal?: string;
  readonly wakeAtMs?: number | null;
}

export interface WorkflowEngine {
  register(workflow: WorkflowDefinition<any, any, any>): this;
  start<TInput, TOutput>(
    workflow: WorkflowDefinition<TInput, TOutput, any>,
    input: TInput,
    options?: { readonly id?: string },
  ): Promise<WorkflowInstance<TOutput>>;
  resume(id: string): Promise<WorkflowInstance<unknown>>;
  signal(id: string, signalName: string, payload?: unknown): Promise<WorkflowInstance<unknown>>;
  tick(): Promise<number>;
  get(id: string): Promise<WorkflowInstance<unknown> | null>;
}

export class UnconfiguredWorkflowEngine implements WorkflowEngine {
  register(): this {
    return this;
  }
  async start(): Promise<WorkflowInstance<any>> {
    throw new Error("WorkflowEngine is not configured. Provide @tamarak/laravel-ts-workflow engine on RuntimeAdapter or use FakeWorkflows in tests.");
  }
  async resume(): Promise<WorkflowInstance<unknown>> {
    throw new Error("WorkflowEngine is not configured.");
  }
  async signal(): Promise<WorkflowInstance<unknown>> {
    throw new Error("WorkflowEngine is not configured.");
  }
  async tick(): Promise<number> {
    return 0;
  }
  async get(): Promise<WorkflowInstance<unknown> | null> {
    return null;
  }
}

// ============================================================================
// Tier 3 Portable Contracts (Broadcasting & Search)
// ============================================================================

export interface BroadcastBus {
  broadcast(
    channels: string | readonly string[],
    event: string,
    payload: unknown,
    options?: { readonly excludeSocketId?: string },
  ): Promise<void>;
}

export class NoopBroadcastBus implements BroadcastBus {
  async broadcast(): Promise<void> {}
}

export interface SearchDocument {
  readonly id: string;
  readonly content: Record<string, unknown>;
  readonly embedding?: readonly number[];
}

export interface SearchHit<T = Record<string, unknown>> {
  readonly id: string;
  readonly score: number;
  readonly document: T;
}

export interface SearchOptions {
  readonly limit?: number;
  readonly filter?: Record<string, unknown>;
}

export interface VectorSearchOptions extends SearchOptions {
  readonly minScore?: number;
}

export interface SearchEngine {
  upsert(index: string, docs: readonly SearchDocument[]): Promise<void>;
  remove(index: string, ids: readonly string[]): Promise<void>;
  search<T = Record<string, unknown>>(index: string, query: string, options?: SearchOptions): Promise<SearchHit<T>[]>;
  vectorSearch<T = Record<string, unknown>>(
    index: string,
    embedding: readonly number[],
    options?: VectorSearchOptions,
  ): Promise<SearchHit<T>[]>;
}

export class UnconfiguredSearchEngine implements SearchEngine {
  async upsert(): Promise<void> {
    throw new Error("SearchEngine is not configured. Provide MemorySearchEngine/SqliteFtsSearchEngine or app.fakeSearch().");
  }
  async remove(): Promise<void> {
    throw new Error("SearchEngine is not configured.");
  }
  async search(): Promise<SearchHit<any>[]> {
    throw new Error("SearchEngine is not configured.");
  }
  async vectorSearch(): Promise<SearchHit<any>[]> {
    throw new Error("SearchEngine is not configured.");
  }
}
