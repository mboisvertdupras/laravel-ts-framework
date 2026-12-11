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
