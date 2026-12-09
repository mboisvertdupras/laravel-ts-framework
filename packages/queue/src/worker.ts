export interface QueueWorkerOptions {
  readonly queue?: string;
  readonly sleepMs?: number;
  readonly maxJobs?: number;
  readonly stopWhenEmpty?: boolean;
  readonly signal?: AbortSignal;
  readonly onProcessed?: (totalProcessed: number) => void;
  readonly onIdle?: () => void;
}

export interface QueueWorkerDriver<TReserved = unknown> {
  workOnce(queue?: string): Promise<boolean>;
  reserveNext?(queue?: string): Promise<TReserved | null>;
  processReserved?(reserved: TReserved): Promise<void>;
}

/**
 * Runs a cooperative, cancellable queue worker polling loop suitable for CLI daemons and background tasks.
 * If stop (`signal.aborted`) fires after reserving a job, that reserved job still finishes running cleanly.
 */
export async function runQueueWorker<TReserved = unknown>(
  driver: QueueWorkerDriver<TReserved>,
  options: QueueWorkerOptions = {},
): Promise<{ readonly processed: number }> {
  const queue = options.queue ?? "default";
  const sleepMs = Math.max(5, options.sleepMs ?? 250);
  const maxJobs = options.maxJobs ?? Number.POSITIVE_INFINITY;
  let processed = 0;

  while (!options.signal?.aborted && processed < maxJobs) {
    let didWork = false;
    if (driver.reserveNext && driver.processReserved) {
      const reserved = await driver.reserveNext(queue);
      if (reserved !== null) {
        await driver.processReserved(reserved);
        didWork = true;
      }
    } else {
      didWork = await driver.workOnce(queue);
    }

    if (didWork) {
      processed++;
      options.onProcessed?.(processed);
      continue;
    }

    if (options.stopWhenEmpty) {
      break;
    }

    options.onIdle?.();
    await abortableSleep(sleepMs, options.signal);
  }

  return { processed };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
