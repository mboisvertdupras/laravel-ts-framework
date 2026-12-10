import { mkdirSync, openSync, readFileSync, closeSync } from "node:fs";
import path from "node:path";
import { OUT_DIR } from "./config";

type Cleanup = { name: string; run: () => Promise<void> | void; syncRun?: () => void };

const cleanups: Cleanup[] = [];
let cleaningUp: Promise<void> | null = null;

/** Register something to tear down when the run ends, however it ends. Teardown runs in reverse order. */
export function onCleanup(name: string, run: () => Promise<void> | void, syncRun?: () => void): void {
  cleanups.push({ name, run, syncRun });
}

export async function runCleanups(): Promise<void> {
  if (cleaningUp) return cleaningUp;
  cleaningUp = (async () => {
    for (const c of [...cleanups].reverse()) {
      try {
        await c.run();
      } catch (error) {
        console.error(`cleanup "${c.name}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    cleanups.length = 0;
  })();
  return cleaningUp;
}

/** Last-resort synchronous teardown for hard exits. */
function runCleanupsSync(): void {
  for (const c of [...cleanups].reverse()) {
    try {
      c.syncRun?.();
    } catch {
      // Nothing more to do at exit.
    }
  }
}

export function installSignalHandlers(): void {
  const handler = (signal: string) => {
    console.error(`\nReceived ${signal}, cleaning up…`);
    void runCleanups().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.on("SIGINT", () => handler("SIGINT"));
  process.on("SIGTERM", () => handler("SIGTERM"));
  process.on("exit", runCleanupsSync);
}

export interface ManagedProcess {
  readonly name: string;
  readonly logFile: string;
  readonly pid: number;
  /** Resolves with the exit code once the process ends. */
  readonly exited: Promise<number>;
  hasExited(): boolean;
  stop(): Promise<void>;
  logTail(lines?: number): string;
}

export function spawnManaged(
  name: string,
  cmd: string[],
  options: { cwd: string; env: Record<string, string> },
): ManagedProcess {
  mkdirSync(OUT_DIR, { recursive: true });
  const logFile = path.join(OUT_DIR, `${name}.log`);
  const fd = openSync(logFile, "w");
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: fd,
    stderr: fd,
  });
  closeSync(fd);
  let exited = false;
  const exitedPromise = proc.exited.then((code) => {
    exited = true;
    return code;
  });

  const managed: ManagedProcess = {
    name,
    logFile,
    pid: proc.pid,
    exited: exitedPromise,
    hasExited: () => exited,
    async stop() {
      if (exited) return;
      proc.kill("SIGTERM");
      const winner = await Promise.race([exitedPromise, Bun.sleep(5000).then(() => "timeout" as const)]);
      if (winner === "timeout") {
        proc.kill("SIGKILL");
        await exitedPromise;
      }
    },
    logTail(lines = 30) {
      try {
        return readFileSync(logFile, "utf8").split("\n").slice(-lines).join("\n");
      } catch {
        return "";
      }
    },
  };

  onCleanup(
    `process ${name}`,
    () => managed.stop(),
    () => {
      if (!exited) proc.kill("SIGKILL");
    },
  );
  return managed;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command to completion, capturing output. */
export async function run(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string>; stdin?: string } = {},
): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** Like {@link run}, but throws with the command's output when it fails. */
export async function runOrThrow(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string>; stdin?: string } = {},
): Promise<RunResult> {
  const result = await run(cmd, options);
  if (result.code !== 0) {
    const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-25).join("\n");
    throw new Error(`Command failed (exit ${result.code}): ${cmd.join(" ")}\n${tail}`);
  }
  return result;
}

export async function waitForHttp(
  url: string,
  options: { timeoutMs: number; proc?: ManagedProcess; label: string },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    if (options.proc?.hasExited()) {
      throw new Error(`${options.label} exited before it was ready.\n${options.proc.logTail()}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" });
      await res.arrayBuffer();
      if (res.status < 500) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(150);
  }
  throw new Error(`${options.label} was not ready at ${url} after ${options.timeoutMs}ms (${lastError}).\n${options.proc?.logTail() ?? ""}`);
}

export function minimalEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
  };
  return { ...env, ...extra };
}
