import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { APP_KEY, APP_NAME, FRAMEWORK_ROOT, OUT_DIR, PORTS, POSTGRES, type AppName } from "./config";
import { applyOverlayPatches, copyOverlayFiles, loadOverlay } from "./overlay";
import { onCleanup, minimalEnv, run, runOrThrow, spawnManaged, waitForHttp, type ManagedProcess } from "./proc";
import { postgresUrl, recreateDatabase } from "./postgres";
import { extractRunDir, type UpstreamShas } from "./upstream";

export interface RunningApp {
  name: AppName;
  baseUrl: string;
  proc: ManagedProcess;
}

export function baseUrl(name: AppName): string {
  return `http://127.0.0.1:${PORTS[name]}`;
}

/** Parse a dotenv file the way the starters' `.env.example` is written (KEY=VALUE, quotes, `${VAR}` references). */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value.replace(/\$\{(\w+)\}/g, (_, name: string) => out[name] ?? "");
  }
  return out;
}

/**
 * The starter's own `.env.example`, with only what a harness has to change: the key, the URL and listener, the
 * database, and debug off so error pages are the production ones rather than a stack trace.
 */
function upstreamEnv(runDir: string, name: "rust" | "go"): Record<string, string> {
  const example = parseDotenv(readFileSync(path.join(runDir, ".env.example"), "utf8"));
  return minimalEnv({
    ...example,
    APP_NAME,
    APP_DEBUG: "false",
    APP_KEY,
    APP_URL: baseUrl(name),
    SERVER_HOST: "127.0.0.1",
    SERVER_PORT: String(PORTS[name]),
    DATABASE_URL: postgresUrl(POSTGRES.databases[name]),
    LOG_CHANNEL: "stderr",
  });
}

async function startUpstream(
  name: "rust" | "go",
  options: { upstreamDir: string; shas: UpstreamShas; binary: string },
  log: (line: string) => void,
): Promise<RunningApp> {
  const starterSha = options.shas[name];
  const runDir = path.join(options.upstreamDir, "build", "run", name);
  await extractRunDir(options.upstreamDir, name, starterSha, runDir);
  // The overlay's files go into the run directory too: the Rust app reads its views from `resources/views` at runtime.
  copyOverlayFiles(loadOverlay(name), runDir);
  if (name === "go") {
    // Data for the one signed route the Go starter has (a private-disk download); see scripts/signed-urls.json.
    mkdirSync(path.join(runDir, "storage", "app", "private"), { recursive: true });
    writeFileSync(path.join(runDir, "storage", "app", "private", "probe.txt"), "probe\n");
  }

  await recreateDatabase(POSTGRES.databases[name]);
  const env = upstreamEnv(runDir, name);

  log(`Migrating ${name} database ${POSTGRES.databases[name]}…`);
  await runOrThrow([options.binary, "migrate", "--force"], { cwd: runDir, env });

  const proc = spawnManaged(name, [options.binary, "serve"], { cwd: runDir, env });
  await waitForHttp(`${baseUrl(name)}/up`, { timeoutMs: 60_000, proc, label: `${name} app` });
  return { name, baseUrl: baseUrl(name), proc };
}

export const startRust = (options: { upstreamDir: string; shas: UpstreamShas; binary: string }, log: (line: string) => void) =>
  startUpstream("rust", options, log);
export const startGo = (options: { upstreamDir: string; shas: UpstreamShas; binary: string }, log: (line: string) => void) =>
  startUpstream("go", options, log);

// --- TS starter -------------------------------------------------------------------------------------------------

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

function hashTree(dir: string): string {
  const hash = createHash("sha256");
  for (const file of listFiles(dir)) {
    hash.update(path.relative(dir, file));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

interface FrameworkPackage {
  name: string;
  dir: string;
}

function frameworkPackages(): FrameworkPackage[] {
  const packagesDir = path.join(FRAMEWORK_ROOT, "packages");
  const out: FrameworkPackage[] = [];
  for (const entry of readdirSync(packagesDir).sort()) {
    const manifest = path.join(packagesDir, entry, "package.json");
    if (!existsSync(manifest)) continue;
    const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name: string }).name;
    out.push({ name, dir: path.join(packagesDir, entry) });
  }
  return out;
}

/** Packages whose installed copy in the app differs from the framework source. */
function staleLinkedPackages(appDir: string, dependencies: Record<string, string>): FrameworkPackage[] {
  return frameworkPackages().filter((pkg) => {
    if (!(pkg.name in dependencies)) return false;
    const installed = path.join(appDir, "node_modules", pkg.name, "src");
    return hashTree(path.join(pkg.dir, "src")) !== hashTree(installed);
  });
}

const STARTER_BACKUP = path.join(OUT_DIR, "starter-backup.json");

/**
 * A run that is killed with SIGKILL cannot undo its link to the framework. The backup it left behind is used to put the
 * starter back before this run looks at it, so that a half-linked starter is never taken for one the user linked.
 */
export function restoreAfterInterruptedRun(appDir: string, log: (line: string) => void): void {
  if (!existsSync(STARTER_BACKUP)) return;
  const backup = JSON.parse(readFileSync(STARTER_BACKUP, "utf8")) as { appDir: string; packageJson: string; lockExisted: boolean };
  if (backup.appDir === appDir) {
    writeFileSync(path.join(appDir, "package.json"), Buffer.from(backup.packageJson, "base64"));
    if (!backup.lockExisted) rmSync(path.join(appDir, "bun.lock"), { force: true });
    log(`Restored ${appDir}/package.json, which an interrupted run had left linked.`);
  }
  rmSync(STARTER_BACKUP, { force: true });
}

export interface PreparedTsApp {
  appDir: string;
  /** What the app depends on, for the report. */
  linked: "linked-by-harness" | "already-linked";
}

/**
 * Point the TS starter at the framework checkout this harness lives in, and install. `bun install` copies `file:`
 * packages, and a copy is not refreshed when only the sources changed, so each linked package is compared with its
 * source afterwards and reinstalled when stale. The starter's package.json (and bun.lock) are put back when the run ends.
 */
export async function prepareTsApp(
  options: { appDir: string; link: boolean },
  log: (line: string) => void,
): Promise<PreparedTsApp> {
  const appDir = path.resolve(options.appDir);
  const manifestPath = path.join(appDir, "package.json");
  if (!existsSync(manifestPath)) throw new Error(`No package.json in TS app directory: ${appDir}`);

  restoreAfterInterruptedRun(appDir, log);

  const original = readFileSync(manifestPath);
  const lockPath = path.join(appDir, "bun.lock");
  const lockExisted = existsSync(lockPath);
  const manifest = JSON.parse(original.toString("utf8")) as { dependencies?: Record<string, string> };
  const alreadyLinked = Object.values(manifest.dependencies ?? {}).some((spec) => spec.startsWith("file:"));

  if (!options.link && !alreadyLinked) {
    throw new Error(`--no-link was given but ${appDir} does not depend on local framework packages (file: specs).`);
  }

  if (options.link && !alreadyLinked) {
    // A copy of the starter's own files outside it, so that a run killed with SIGKILL can still be undone by the next one.
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(
      STARTER_BACKUP,
      JSON.stringify({ appDir, packageJson: original.toString("base64"), lockExisted }),
    );
    const restore = () => {
      writeFileSync(manifestPath, original);
      if (!lockExisted) rmSync(lockPath, { force: true });
      rmSync(STARTER_BACKUP, { force: true });
    };
    onCleanup("restore TS starter package.json", restore, restore);
    log(`Linking ${appDir} to ${FRAMEWORK_ROOT}…`);
    await runOrThrow([process.execPath, "scripts/use-local-framework.ts", FRAMEWORK_ROOT], { cwd: appDir });
  }

  if (!existsSync(path.join(appDir, "node_modules")) || options.link) {
    await runOrThrow([process.execPath, "install"], { cwd: appDir });
  }

  const linkedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { dependencies?: Record<string, string> };
  const dependencies = linkedManifest.dependencies ?? {};
  let stale = staleLinkedPackages(appDir, dependencies);
  if (stale.length > 0) {
    log(`Reinstalling ${stale.length} stale linked package(s): ${stale.map((p) => p.name).join(", ")}`);
    for (const pkg of stale) rmSync(path.join(appDir, "node_modules", pkg.name), { recursive: true, force: true });
    await runOrThrow([process.execPath, "install", "--force"], { cwd: appDir });
    stale = staleLinkedPackages(appDir, dependencies);
    if (stale.length > 0) {
      throw new Error(`Linked framework packages still differ from the framework sources: ${stale.map((p) => p.name).join(", ")}`);
    }
  }

  return { appDir, linked: alreadyLinked ? "already-linked" : "linked-by-harness" };
}

/**
 * The directory the TS app runs from: a copy of the starter's files as they are in the checkout (tracked files and
 * untracked ones that are not ignored, so uncommitted work is tested, but no `.env` file), with the conformance overlay
 * laid over it. `node_modules` is a link to the checkout's, so that the app and the overlay load the same framework
 * packages. The checkout itself is only read.
 */
export async function prepareTsRunDir(starterDir: string, upstreamDir: string): Promise<string> {
  const runDir = path.join(upstreamDir, "build", "run", "ts");
  // `rm -r` does not follow a link, but the checkout's node_modules is not worth any risk: unlink it first.
  const link = path.join(runDir, "node_modules");
  if (existsSync(link) && lstatSync(link).isSymbolicLink()) unlinkSync(link);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });

  const listed = await runOrThrow(["git", "-C", starterDir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  for (const file of new Set(listed.stdout.split("\0").filter(Boolean))) {
    const source = path.join(starterDir, file);
    if (!existsSync(source) || !statSync(source).isFile()) continue;
    const target = path.join(runDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
  }

  const modules = path.join(starterDir, "node_modules");
  if (!existsSync(modules)) throw new Error(`${starterDir} has no node_modules; the TS app was not installed.`);
  symlinkSync(modules, link, "dir");

  const overlay = loadOverlay("ts");
  copyOverlayFiles(overlay, runDir);
  applyOverlayPatches(overlay, runDir);
  return runDir;
}

export async function startTs(appDir: string): Promise<RunningApp> {
  const env = minimalEnv({
    PORT: String(PORTS.ts),
    APP_NAME,
    APP_ENV: "local",
    APP_KEY,
    DB_FILE: ":memory:",
    STRIPE_KEY: "sk_test_stub",
    SERVER_IDLE_TIMEOUT: "75",
  });
  const proc = spawnManaged("ts", [process.execPath, "run", "src/entrypoints/bun.ts"], { cwd: appDir, env });
  await waitForHttp(`${baseUrl("ts")}/up`, { timeoutMs: 60_000, proc, label: "ts app" });
  return { name: "ts", baseUrl: baseUrl("ts"), proc };
}

export async function stopApps(apps: RunningApp[]): Promise<void> {
  await Promise.all(apps.map((app) => app.proc.stop()));
}

/** `port: command (pid)` for each listener on the given ports, so that a stale process can be found and stopped. */
export async function describePortHolders(ports: number[]): Promise<string[]> {
  const out: string[] = [];
  for (const port of ports) {
    const result = await run(["lsof", `-iTCP:${port}`, "-sTCP:LISTEN", "-n", "-P", "-F", "pc"]);
    const pid = /^p(\d+)/m.exec(result.stdout)?.[1];
    const command = /^c(.+)$/m.exec(result.stdout)?.[1];
    out.push(`${port}: ${command ?? "unknown"} (pid ${pid ?? "?"})`);
  }
  return out;
}

/** Harness ports that currently have a listener. All of them must be free before a run starts and after it ends. */
export async function busyPorts(): Promise<number[]> {
  const busy: number[] = [];
  for (const port of [...Object.values(PORTS), POSTGRES.hostPort]) {
    const result = await run(["lsof", `-iTCP:${port}`, "-sTCP:LISTEN", "-t", "-n", "-P"]);
    if (result.stdout.trim() !== "") busy.push(port);
  }
  return busy;
}
