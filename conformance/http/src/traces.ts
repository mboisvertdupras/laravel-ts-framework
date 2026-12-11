import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TRACES_DIR, type AppName } from "./config";
import type { Trace } from "./types";

export function traceFile(app: AppName, script: string): string {
  return path.join(TRACES_DIR, app, `${script}.json`);
}

export function readPreviousTrace(app: AppName, script: string): Trace | null {
  const file = traceFile(app, script);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Trace;
  } catch {
    return null;
  }
}

export function writeTraces(traces: Trace[], options: { prune: boolean; apps: AppName[]; scripts: string[] }): void {
  for (const trace of traces) {
    const file = traceFile(trace.app, trace.script);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(trace, null, 2)}\n`);
  }
  if (!options.prune) return;
  // A script that was renamed or deleted must not leave a stale trace behind.
  for (const app of options.apps) {
    const dir = path.join(TRACES_DIR, app);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (file.endsWith(".json") && !options.scripts.includes(file.replace(/\.json$/, ""))) rmSync(path.join(dir, file));
    }
  }
}
