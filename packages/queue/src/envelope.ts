import type { QueueBatchOptions } from "@tamarak/laravel-ts-core";

export interface SerializedQueueStep {
  readonly jobName: string;
  readonly payload: unknown;
}

export interface QueuedJobEnvelope {
  readonly uuid: string;
  readonly jobName: string;
  readonly queue: string;
  readonly payload: unknown;
  readonly tries: number;
  readonly attempt: number;
  readonly context?: Record<string, unknown>;
  readonly chain?: readonly SerializedQueueStep[];
  readonly chainQueue?: string;
  readonly batchId?: string;
  /**
   * Unix seconds before which the job must not run. Set by the SQS driver for delays beyond SQS's 15 minute
   * maximum: the message is received early, sent again with the remaining delay, and finally runs at this time.
   */
  readonly availableAt?: number;
}

/**
 * The whole Unix second a job delayed by `delayMs` from `nowMs` becomes available. Queue stores keep whole seconds,
 * so a positive delay is rounded up (a job never runs early); a zero or negative delay is the current second.
 */
export function availableAtSeconds(nowMs: number, delayMs: number): number {
  return delayMs > 0 ? Math.ceil((nowMs + delayMs) / 1_000) : Math.floor(nowMs / 1_000);
}

export interface BatchTrackerState {
  readonly batchId: string;
  remaining: number;
  failed: boolean;
  firstError?: unknown;
  finished: boolean;
  readonly options: QueueBatchOptions<any>;
}

export interface FailedJobRecord {
  readonly id: number;
  readonly uuid: string;
  readonly queue: string;
  readonly payload: string;
  readonly exception: string;
  readonly failedAt: number;
}
