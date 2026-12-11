import { minutes, type AppContext, type Duration, type JobDefinition } from "@tamarak/laravel-ts-core";

export interface ScheduledTaskEntry<TCtx = AppContext> {
  readonly id: string;
  readonly description: string;
  cronExpression: string;
  overlapTtl?: Duration;
  preventOverlapping: boolean;
  readonly run: (ctx: TCtx) => Promise<void> | void;
}

export class ScheduledEventBuilder<TCtx = AppContext> {
  constructor(private readonly entry: ScheduledTaskEntry<TCtx>) {}

  cron(expression: string): this {
    this.entry.cronExpression = expression;
    return this;
  }

  everyMinute(): this {
    return this.cron("* * * * *");
  }

  everyFiveMinutes(): this {
    return this.cron("*/5 * * * *");
  }

  everyTenMinutes(): this {
    return this.cron("*/10 * * * *");
  }

  everyFifteenMinutes(): this {
    return this.cron("*/15 * * * *");
  }

  hourly(): this {
    return this.cron("0 * * * *");
  }

  daily(): this {
    return this.cron("0 0 * * *");
  }

  dailyAt(timeHHMM: string): this {
    const [hourStr, minStr] = timeHHMM.split(":");
    const hour = Number(hourStr ?? 0);
    const minute = Number(minStr ?? 0);
    return this.cron(`${minute} ${hour} * * *`);
  }

  weekly(): this {
    return this.cron("0 0 * * 0");
  }

  monthly(): this {
    return this.cron("0 0 1 * *");
  }

  withoutOverlapping(ttl: Duration = minutes(10)): this {
    this.entry.preventOverlapping = true;
    this.entry.overlapTtl = ttl;
    return this;
  }

  description(text: string): this {
    (this.entry as { description: string }).description = text;
    return this;
  }
}

export class Schedule<TCtx extends AppContext<any, any, any, any> = AppContext> {
  readonly entries: ScheduledTaskEntry<TCtx>[] = [];

  call(name: string, run: (ctx: TCtx) => Promise<void> | void): ScheduledEventBuilder<TCtx> {
    const entry: ScheduledTaskEntry<TCtx> = {
      id: name,
      description: name,
      cronExpression: "* * * * *",
      preventOverlapping: false,
      run,
    };
    this.entries.push(entry);
    return new ScheduledEventBuilder(entry);
  }

  job<TPayload>(job: JobDefinition<TPayload, any>, payload: TPayload): ScheduledEventBuilder<TCtx> {
    return this.call(`job:${job.name}`, (ctx) => ctx.queue.dispatch(job, payload));
  }

  dueTasks(at: Date): ScheduledTaskEntry<TCtx>[] {
    return this.entries.filter((entry) => matchesCron(entry.cronExpression, at));
  }
}

export function defineSchedule<TCtx extends AppContext<any, any, any, any> = AppContext>(
  configure: (schedule: Schedule<TCtx>) => void,
): Schedule<TCtx> {
  const schedule = new Schedule<TCtx>();
  configure(schedule);
  return schedule;
}

/**
 * Matches a standard 5-field UTC cron expression (`min hour dom month dow`) against `date`.
 * Supports wildcards, step intervals, ranges, and comma-separated lists.
 */
export function matchesCron(expression: string, date: Date): boolean {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression "${expression}": expected 5 fields.`);
  }
  const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  return (
    matchField(minExpr, date.getUTCMinutes(), 0, 59) &&
    matchField(hourExpr, date.getUTCHours(), 0, 23) &&
    matchField(domExpr, date.getUTCDate(), 1, 31) &&
    matchField(monthExpr, date.getUTCMonth() + 1, 1, 12) &&
    matchField(dowExpr, date.getUTCDay(), 0, 6)
  );
}

function matchField(expr: string, value: number, min: number, max: number): boolean {
  for (const segment of expr.split(",")) {
    const [rangePart, stepStr] = segment.split("/");
    const step = stepStr ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) return false;

    if (rangePart === "*") {
      if ((value - min) % step === 0) return true;
      continue;
    }

    if (rangePart && rangePart.includes("-")) {
      const [startStr, endStr] = rangePart.split("-");
      const start = Number(startStr);
      const end = Number(endStr);
      if (value >= start && value <= end && (value - start) % step === 0) {
        return true;
      }
      continue;
    }

    const exact = Number(rangePart);
    if (value === exact) return true;
  }
  return false;
}

export async function runDueScheduledTasks<TCtx extends AppContext<any, any, any, any> = AppContext>(
  ctx: TCtx,
  schedule: Schedule<TCtx>,
): Promise<string[]> {
  const due = schedule.dueTasks(ctx.clock.now());
  const ran: string[] = [];

  for (const task of due) {
    if (task.preventOverlapping) {
      const lock = ctx.cache.lock(`schedule:${task.id}`, task.overlapTtl ?? minutes(10));
      if (!(await lock.acquire())) {
        continue;
      }
      try {
        await task.run(ctx);
        ran.push(task.id);
      } finally {
        await lock.release();
      }
    } else {
      await task.run(ctx);
      ran.push(task.id);
    }
  }

  return ran;
}
