#!/usr/bin/env bun
/**
 * Differential HTTP conformance: replay request scripts against Laravel for Rust, Laravel for Go and Laravel for
 * TypeScript, normalise what comes back, and diff it. See README.md.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { ALLOWLIST_FILE, APP_NAMES, DEFAULT_UPSTREAM_DIR, POSTGRES, type AppName } from "./src/config";
import { classify, loadAllowlist } from "./src/allowlist";
import { busyPorts, describePortHolders, prepareTsApp, prepareTsRunDir, restoreAfterInterruptedRun, startGo, startRust, startTs, stopApps, type RunningApp } from "./src/apps";
import { diffAgainstPrevious, diffTraces, type Difference, type TraceChange } from "./src/diff";
import { loadScripts, runScript, type LoadedScript } from "./src/engine";
import { ensureDocker, startPostgres } from "./src/postgres";
import { installSignalHandlers, run, runCleanups } from "./src/proc";
import { formatReport, summaryLine, type ReportInput } from "./src/report";
import { readPreviousTrace, writeTraces } from "./src/traces";
import type { Trace } from "./src/types";
import { buildGo, buildRust, resolveShas, type BuiltApp, type UpstreamShas } from "./src/upstream";

const HELP = `Usage: bun run conformance:http -- --ts-app <path> [options]

  --ts-app <path>            Checkout of the laravel-ts starter app to test (or set LARAVEL_TS_APP)
  --no-link                  The starter is already linked to this framework checkout; do not touch package.json
  --upstream-dir <path>      Directory with the clones rust-framework, go-framework, rust, go (default ~/.cache/laravel-ts-upstream)
  --upstream-file <path>     JSON or Markdown (UPSTREAM.md) naming a SHA per repository
  --rust-framework-sha <sha> --go-framework-sha <sha> --rust-sha <sha> --go-sha <sha>
                             Pin a repository to a SHA (default: the clone's HEAD)
  --rebuild                  Ignore the build cache
  --only <a,b>               Run only these scripts
  --apps <rust,go,ts>        Run only these apps (skips the unused-allowlist check)
  --no-write-traces          Do not update conformance/http/traces
  --from-traces              Run nothing: diff the traces already on disk (for working on the allowlist)
  --json <file>              Also write the report as JSON
  --strict-unused            Exit non-zero when an expected-differences entry no longer occurs
  -h, --help
`;

function log(line: string): void {
  console.error(`[conformance] ${line}`);
}

interface Collected {
  traces: Trace[];
  builds: ReportInput["builds"];
  tsLink: string;
  scriptErrors: string[];
}

interface Options {
  apps: AppName[];
  scripts: LoadedScript[];
  shas: UpstreamShas;
  upstreamDir: string;
  tsApp: string | undefined;
  link: boolean;
  rebuild: boolean;
}

/** Build, start and replay everything; every process and container started here is stopped by the registered cleanups. */
async function collectLive(options: Options): Promise<Collected> {
  const { apps, scripts, shas, upstreamDir } = options;
  const builds: ReportInput["builds"] = [];
  let rustBuild: BuiltApp | undefined;
  let goBuild: BuiltApp | undefined;

  const [rust, go] = await Promise.all([
    apps.includes("rust") ? buildRust(upstreamDir, shas, { rebuild: options.rebuild }, log) : undefined,
    apps.includes("go") ? buildGo(upstreamDir, shas, { rebuild: options.rebuild }, log) : undefined,
  ]);
  rustBuild = rust;
  goBuild = go;
  if (rust) builds.push({ app: "rust", fromCache: rust.fromCache, seconds: rust.seconds });
  if (go) builds.push({ app: "go", fromCache: go.fromCache, seconds: go.seconds });

  let tsLink = "not run";
  let tsDir = "";
  if (apps.includes("ts") && options.tsApp) {
    const prepared = await prepareTsApp({ appDir: options.tsApp, link: options.link }, log);
    tsDir = prepared.appDir;
    tsLink = `${prepared.linked} (${prepared.appDir})`;
  }

  if (apps.includes("rust") || apps.includes("go")) {
    await ensureDocker(log);
    await startPostgres(log);
  }

  const running: RunningApp[] = [];
  const traces: Trace[] = [];
  const scriptErrors: string[] = [];
  try {
    log("Starting apps…");
    const starters: Array<Promise<RunningApp>> = [];
    if (rustBuild) starters.push(startRust({ upstreamDir, shas, binary: rustBuild.binary }, log));
    if (goBuild) starters.push(startGo({ upstreamDir, shas, binary: goBuild.binary }, log));
    if (apps.includes("ts")) starters.push(prepareTsRunDir(tsDir, upstreamDir).then(startTs));
    running.push(...(await Promise.all(starters)));

    for (const app of apps) {
      const target = running.find((r) => r.name === app);
      if (!target) throw new Error(`${app} did not start.`);
      for (const script of scripts) {
        const trace = await runScript(script, app, target.baseUrl);
        traces.push(trace);
        for (const step of trace.steps) {
          if (step.error) scriptErrors.push(`${app}/${script.name}/${step.id}: ${step.error}`);
        }
      }
      log(`${app}: ${scripts.length} scripts replayed`);
    }
  } finally {
    await stopApps(running);
  }
  return { traces, builds, tsLink, scriptErrors };
}

function collectFromDisk(apps: AppName[], scripts: LoadedScript[]): Collected {
  const traces: Trace[] = [];
  for (const app of apps) {
    for (const script of scripts) {
      const trace = readPreviousTrace(app, script.name);
      if (!trace) throw new Error(`--from-traces: no stored trace for ${app}/${script.name}.`);
      traces.push(trace);
    }
  }
  return { traces, builds: [], tsLink: "not run (stored traces)", scriptErrors: [] };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2).filter((arg, i) => !(arg === "--" && i === 0));
  const { values: flags } = parseArgs({
    args: argv,
    options: {
      "ts-app": { type: "string" },
      "no-link": { type: "boolean" },
      "upstream-dir": { type: "string" },
      "upstream-file": { type: "string" },
      "rust-framework-sha": { type: "string" },
      "go-framework-sha": { type: "string" },
      "rust-sha": { type: "string" },
      "go-sha": { type: "string" },
      rebuild: { type: "boolean" },
      only: { type: "string" },
      apps: { type: "string" },
      "no-write-traces": { type: "boolean" },
      "from-traces": { type: "boolean" },
      json: { type: "string" },
      "strict-unused": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (flags.help) {
    console.log(HELP);
    return 0;
  }

  const apps = (flags.apps ? flags.apps.split(",").map((s) => s.trim()) : [...APP_NAMES]) as AppName[];
  for (const app of apps) if (!APP_NAMES.includes(app)) throw new Error(`Unknown app "${app}". Choose from ${APP_NAMES.join(", ")}.`);
  if (apps.length < 2) throw new Error("Pick at least two apps to compare.");
  const onlyScripts = flags.only ? flags.only.split(",").map((s) => s.trim()) : null;
  const fullRun = apps.length === APP_NAMES.length && onlyScripts === null;
  const fromTraces = Boolean(flags["from-traces"]);

  const tsApp = flags["ts-app"] ?? process.env.LARAVEL_TS_APP;
  if (!fromTraces && apps.includes("ts") && !tsApp) {
    throw new Error(`Pass --ts-app <path-to-laravel-ts-starter> (or set LARAVEL_TS_APP).\n\n${HELP}`);
  }

  installSignalHandlers();

  if (!fromTraces) {
    if (tsApp) restoreAfterInterruptedRun(path.resolve(tsApp), (line) => console.error(`[conformance] ${line}`));
    const busy = await busyPorts();
    if (busy.length > 0) {
      const holders = await describePortHolders(busy);
      throw new Error(
        `Ports already in use. The harness owns 18101-18103 and 15432; stop whatever holds them (a run killed with SIGKILL leaves its apps and the ${POSTGRES.container} container behind):\n  ${holders.join("\n  ")}`,
      );
    }
    preflightPassed = true;
  }

  const upstreamDir = flags["upstream-dir"] ?? DEFAULT_UPSTREAM_DIR;
  const scripts = loadScripts(onlyScripts);
  const { shas, sources } = await resolveShas({
    upstreamDir,
    file: flags["upstream-file"],
    flags: {
      "rust-framework": flags["rust-framework-sha"],
      "go-framework": flags["go-framework-sha"],
      rust: flags["rust-sha"],
      go: flags["go-sha"],
    },
  });

  const collected = fromTraces
    ? collectFromDisk(apps, scripts)
    : await collectLive({ apps, scripts, shas, upstreamDir, tsApp, link: !flags["no-link"], rebuild: Boolean(flags.rebuild) });
  const { traces, builds, tsLink, scriptErrors } = collected;

  const differences: Difference[] = [];
  for (const script of scripts) {
    differences.push(...diffTraces(script.name, traces.filter((t) => t.script === script.name)));
  }
  const classified = classify(differences, loadAllowlist(ALLOWLIST_FILE));

  const changes: TraceChange[] = fromTraces
    ? []
    : traces.flatMap((trace) => diffAgainstPrevious(readPreviousTrace(trace.app, trace.script), trace));
  if (!fromTraces && !flags["no-write-traces"]) {
    writeTraces(traces, { prune: fullRun, apps, scripts: scripts.map((s) => s.name) });
  }

  const report: ReportInput = {
    shas,
    shaSources: sources,
    builds,
    tsLink,
    apps,
    traces,
    scriptNames: scripts.map((s) => s.name),
    classified,
    changes,
    checkUnused: fullRun,
    scriptErrors,
  };
  console.log(formatReport(report));
  console.log("");
  console.log(summaryLine(report));
  if (flags.json) {
    await Bun.write(
      flags.json,
      `${JSON.stringify(
        {
          shas,
          unexpected: classified.unexpected.map(({ diff }) => diff),
          expected: classified.expected.length,
          unused: classified.unused.map((entry) => entry.id),
          changes,
          scriptErrors,
        },
        null,
        2,
      )}\n`,
    );
  }

  const failed =
    classified.unexpected.length > 0 ||
    scriptErrors.length > 0 ||
    (flags["strict-unused"] === true && fullRun && classified.unused.length > 0);
  return failed ? 1 : 0;
}

async function verifyTeardown(): Promise<string[]> {
  const problems: string[] = [];
  const busy = await busyPorts();
  if (busy.length > 0) problems.push(`ports still listening: ${busy.join(", ")}`);
  const ps = await run(["docker", "ps", "-a", "--filter", `name=${POSTGRES.container}`, "-q"]).catch(() => null);
  if (ps && ps.code === 0 && ps.stdout.trim() !== "") problems.push(`container ${POSTGRES.container} still exists`);
  return problems;
}

let preflightPassed = false;
let exitCode = 2;
try {
  exitCode = await main();
} catch (error) {
  console.error(`\n[conformance] ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 2;
} finally {
  await runCleanups();
}
// Only what this run started is its to verify; a refused start (ports held by someone else) started nothing.
const problems = preflightPassed ? await verifyTeardown() : [];
if (problems.length > 0) {
  console.error(`[conformance] teardown incomplete: ${problems.join("; ")}`);
  exitCode = 2;
}
process.exit(exitCode);
