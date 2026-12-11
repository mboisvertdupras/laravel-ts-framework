import type { Duration } from "./clock.js";

export interface ProcessOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly stdin?: string;
  readonly timeout?: Duration;
}

export interface ProcessResult {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly successful: boolean;
  readonly failed: boolean;
  throw(): ProcessResult;
}

export class ProcessFailedError extends Error {
  constructor(public readonly result: ProcessResult) {
    super(`Process "${result.command}" exited with code ${result.exitCode}: ${result.stderr.trim()}`);
    this.name = "ProcessFailedError";
  }
}

export function createProcessResult(input: {
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): ProcessResult {
  const successful = input.exitCode === 0;
  const result: ProcessResult = {
    command: input.command,
    exitCode: input.exitCode,
    stdout: input.stdout,
    stderr: input.stderr,
    successful,
    failed: !successful,
    throw() {
      if (!successful) {
        throw new ProcessFailedError(result);
      }
      return result;
    },
  };
  return result;
}

export interface ProcessRunner {
  run(command: string | readonly string[], options?: ProcessOptions): Promise<ProcessResult>;
}

export class UnconfiguredProcessRunner implements ProcessRunner {
  async run(command: string | readonly string[]): Promise<ProcessResult> {
    const cmd = Array.isArray(command) ? command.join(" ") : String(command);
    throw new Error(
      `ProcessRunner is not supported in this runtime (tried to execute "${cmd}"). Wire BunProcessRunner or use app.fakeProcess() in tests.`,
    );
  }
}

export interface RecordedProcessInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: ProcessOptions;
  readonly result: ProcessResult;
}

export interface FakeProcessSpec {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

type ProcessMatcher = string | RegExp | ((command: string) => boolean);
type ProcessResponder = FakeProcessSpec | ((command: string, options?: ProcessOptions) => FakeProcessSpec | Promise<FakeProcessSpec>);

/**
 * In-memory ProcessRunner fake with wildcard stubs and assertions.
 */
export class FakeProcess implements ProcessRunner {
  readonly recorded: RecordedProcessInvocation[] = [];
  private readonly stubs: Array<{ matcher: ProcessMatcher; responder: ProcessResponder }> = [];
  private strayBlocked = false;

  stub(matcher: ProcessMatcher, responder: ProcessResponder): this {
    this.stubs.push({ matcher, responder });
    return this;
  }

  preventStrayProcesses(enabled = true): this {
    this.strayBlocked = enabled;
    return this;
  }

  async run(command: string | readonly string[], options?: ProcessOptions): Promise<ProcessResult> {
    const args = typeof command === "string" ? command.trim().split(/\s+/) : [...command];
    const cmdStr = typeof command === "string" ? command : command.join(" ");
    const matched = this.findMatch(cmdStr);

    if (!matched && this.strayBlocked) {
      throw new Error(`Stray process execution blocked by FakeProcess: "${cmdStr}"`);
    }

    const spec: FakeProcessSpec = matched
      ? typeof matched.responder === "function"
        ? await matched.responder(cmdStr, options)
        : matched.responder
      : { exitCode: 0, stdout: "", stderr: "" };

    const result = createProcessResult({
      command: cmdStr,
      exitCode: spec.exitCode ?? 0,
      stdout: spec.stdout ?? "",
      stderr: spec.stderr ?? "",
    });

    this.recorded.push({ command: cmdStr, args, options, result });
    return result;
  }

  assertRan(predicate: string | ((rec: RecordedProcessInvocation) => boolean)): void {
    const check =
      typeof predicate === "string"
        ? (rec: RecordedProcessInvocation) => rec.command === predicate || rec.command.includes(predicate)
        : predicate;
    if (!this.recorded.some(check)) {
      throw new Error("Expected matching process command to have been executed.");
    }
  }

  assertNotRan(predicate: string | ((rec: RecordedProcessInvocation) => boolean)): void {
    const check =
      typeof predicate === "string"
        ? (rec: RecordedProcessInvocation) => rec.command === predicate || rec.command.includes(predicate)
        : predicate;
    if (this.recorded.some(check)) {
      throw new Error("Expected matching process command NOT to have been executed.");
    }
  }

  assertRanTimes(predicate: (rec: RecordedProcessInvocation) => boolean, expected: number): void {
    const count = this.recorded.filter(predicate).length;
    if (count !== expected) {
      throw new Error(`Expected matching process to run ${expected} time(s), ran ${count} time(s).`);
    }
  }

  assertNothingRan(): void {
    if (this.recorded.length > 0) {
      throw new Error(`Expected no processes to run, ran: ${this.recorded.map((r) => r.command).join(", ")}`);
    }
  }

  private findMatch(cmd: string) {
    for (let i = this.stubs.length - 1; i >= 0; i--) {
      const s = this.stubs[i]!;
      if (typeof s.matcher === "string") {
        if (s.matcher === "*" || s.matcher === cmd || matchGlob(s.matcher, cmd)) {
          return s;
        }
      } else if (s.matcher instanceof RegExp) {
        if (s.matcher.test(cmd)) return s;
      } else if (s.matcher(cmd)) {
        return s;
      }
    }
    return null;
  }
}

function matchGlob(pattern: string, target: string): boolean {
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(target);
}
