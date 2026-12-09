export interface Duration {
  readonly milliseconds: number;
}

export function milliseconds(n: number): Duration {
  return { milliseconds: n };
}

export function seconds(n: number): Duration {
  return { milliseconds: n * 1_000 };
}

export function minutes(n: number): Duration {
  return { milliseconds: n * 60_000 };
}

export function hours(n: number): Duration {
  return { milliseconds: n * 3_600_000 };
}

export function days(n: number): Duration {
  return { milliseconds: n * 86_400_000 };
}

export function addDuration(date: Date, duration: Duration): Date {
  return new Date(date.getTime() + duration.milliseconds);
}

export interface Clock {
  now(): Date;
  unixSeconds(): number;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  unixSeconds(): number {
    return Math.floor(Date.now() / 1_000);
  }
}

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initial: Date | number = new Date("2026-12-07T12:00:00.000Z")) {
    this.currentMs = typeof initial === "number" ? initial : initial.getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  unixSeconds(): number {
    return Math.floor(this.currentMs / 1_000);
  }

  freeze(at: Date): void {
    this.currentMs = at.getTime();
  }

  travel(duration: Duration): void {
    this.currentMs += duration.milliseconds;
  }
}
