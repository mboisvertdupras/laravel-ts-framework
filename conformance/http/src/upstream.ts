import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UPSTREAM_REPOS, type UpstreamRepo } from "./config";
import { run, runOrThrow } from "./proc";

export type UpstreamShas = Record<UpstreamRepo, string>;

export interface UpstreamInput {
  /** Directory holding the read-only clones (`rust-framework`, `go-framework`, `rust`, `go`) and `build/`. */
  upstreamDir: string;
  /** Explicit SHAs from CLI flags. */
  flags: Partial<Record<UpstreamRepo, string>>;
  /** A JSON or Markdown file (such as `UPSTREAM.md`) naming a SHA for each repository. */
  file?: string;
}

/**
 * Pull a SHA for each repository out of a JSON object (`{"rust-framework": "…"}`) or out of free text where a line
 * names the repository (`laravel/rust-framework`) and carries a 40-character SHA, as a table row in UPSTREAM.md does.
 */
export function parseUpstreamFile(text: string): Partial<Record<UpstreamRepo, string>> {
  const found: Partial<Record<UpstreamRepo, string>> = {};
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    for (const repo of UPSTREAM_REPOS) {
      const value = parsed[repo];
      if (typeof value === "string" && /^[0-9a-f]{7,40}$/i.test(value)) found[repo] = value;
    }
    return found;
  } catch {
    // Not JSON: scan lines.
  }
  for (const line of text.split("\n")) {
    for (const repo of UPSTREAM_REPOS) {
      if (found[repo]) continue;
      const named = new RegExp(`laravel/${repo}(?![-\\w])`);
      if (!named.test(line)) continue;
      const sha = /\b([0-9a-f]{40})\b/i.exec(line);
      if (sha?.[1]) found[repo] = sha[1].toLowerCase();
    }
  }
  return found;
}

export async function resolveShas(input: UpstreamInput): Promise<{ shas: UpstreamShas; sources: Record<UpstreamRepo, string> }> {
  const fromFile = input.file ? parseUpstreamFile(readFileSync(input.file, "utf8")) : {};
  const shas = {} as UpstreamShas;
  const sources = {} as Record<UpstreamRepo, string>;

  for (const repo of UPSTREAM_REPOS) {
    const clone = path.join(input.upstreamDir, repo);
    if (!existsSync(path.join(clone, ".git"))) {
      throw new Error(`Upstream clone not found: ${clone}`);
    }
    const requested = input.flags[repo] ?? fromFile[repo];
    const spec = requested ?? "HEAD";
    const resolved = await run(["git", "-C", clone, "rev-parse", "--verify", `${spec}^{commit}`]);
    if (resolved.code !== 0) {
      throw new Error(
        `SHA ${spec} for ${repo} is not in ${clone}. The clones are read-only for this harness; fetch them first.`,
      );
    }
    shas[repo] = resolved.stdout.trim();
    sources[repo] = input.flags[repo] ? "flag" : fromFile[repo] ? "file" : "clone HEAD";
  }
  return { shas, sources };
}

export interface BuiltApp {
  /** Extracted starter sources at the pinned SHA (not the cached build directory itself). */
  starterSha: string;
  binary: string;
  fromCache: boolean;
  seconds: number;
}

const short = (sha: string) => sha.slice(0, 12);

async function extract(clone: string, sha: string, dest: string): Promise<void> {
  mkdirSync(dest, { recursive: true });
  const archive = Bun.spawn(["git", "-C", clone, "archive", sha], { stdout: "pipe", stderr: "pipe" });
  const tar = Bun.spawn(["tar", "-x", "-C", dest], { stdin: archive.stdout, stderr: "pipe" });
  const [archiveCode, tarCode] = await Promise.all([archive.exited, tar.exited]);
  if (archiveCode !== 0 || tarCode !== 0) {
    throw new Error(`Could not extract ${clone} at ${sha} into ${dest}.`);
  }
}

/**
 * Extract a pristine copy of a starter at its pinned SHA into a fresh directory for one run, so the cached build
 * directory never accumulates runtime state (storage files, logs) between runs.
 */
export async function extractRunDir(upstreamDir: string, repo: "rust" | "go", sha: string, dest: string): Promise<void> {
  rmSync(dest, { recursive: true, force: true });
  await extract(path.join(upstreamDir, repo), sha, dest);
}

interface Marker {
  starterSha: string;
  frameworkSha: string;
  binary: string;
}

function readMarker(dir: string): Marker | null {
  try {
    return JSON.parse(readFileSync(path.join(dir, ".built.json"), "utf8")) as Marker;
  } catch {
    return null;
  }
}

function cacheHit(dir: string, starterSha: string, frameworkSha: string): Marker | null {
  const marker = readMarker(dir);
  if (!marker) return null;
  if (marker.starterSha !== starterSha || marker.frameworkSha !== frameworkSha) return null;
  return existsSync(marker.binary) ? marker : null;
}

export async function buildRust(
  upstreamDir: string,
  shas: UpstreamShas,
  options: { rebuild: boolean },
  log: (line: string) => void,
): Promise<BuiltApp> {
  const dir = path.join(upstreamDir, "build", "rust", `${short(shas.rust)}-${short(shas["rust-framework"])}`);
  const hit = options.rebuild ? null : cacheHit(dir, shas.rust, shas["rust-framework"]);
  if (hit) return { starterSha: shas.rust, binary: hit.binary, fromCache: true, seconds: 0 };

  const started = Date.now();
  log(`Building laravel/rust ${short(shas.rust)} against rust-framework ${short(shas["rust-framework"])}…`);
  rmSync(dir, { recursive: true, force: true });
  const appDir = path.join(dir, "app");
  const frameworkDir = path.join(dir, "framework");
  await extract(path.join(upstreamDir, "rust"), shas.rust, appDir);
  await extract(path.join(upstreamDir, "rust-framework"), shas["rust-framework"], frameworkDir);

  // Start from the framework's own lockfile so the dependency graph the framework was tested with is reused
  // and a weekly rebuild does not drift to whatever crates.io published since.
  writeFileSync(path.join(appDir, "Cargo.lock"), readFileSync(path.join(frameworkDir, "Cargo.lock")));

  const manifest = readFileSync(path.join(appDir, "Cargo.toml"), "utf8");
  const packageSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(manifest)?.[1] ?? "";
  const crateName = /^\s*name\s*=\s*"([^"]+)"/m.exec(packageSection)?.[1];
  if (!crateName) throw new Error("Could not read the package name from the Rust starter's Cargo.toml.");

  await runOrThrow(
    ["cargo", "build", "--config", `patch.crates-io.laravel-rust.path="${frameworkDir}"`],
    { cwd: appDir, env: { ...(process.env as Record<string, string>), CARGO_TARGET_DIR: path.join(appDir, "target") } },
  );

  const binary = path.join(appDir, "target", "debug", crateName);
  if (!existsSync(binary)) throw new Error(`cargo build finished but ${binary} does not exist.`);
  writeFileSync(path.join(dir, ".built.json"), `${JSON.stringify({ starterSha: shas.rust, frameworkSha: shas["rust-framework"], binary } satisfies Marker, null, 2)}\n`);
  return { starterSha: shas.rust, binary, fromCache: false, seconds: (Date.now() - started) / 1000 };
}

export async function buildGo(
  upstreamDir: string,
  shas: UpstreamShas,
  options: { rebuild: boolean },
  log: (line: string) => void,
): Promise<BuiltApp> {
  const dir = path.join(upstreamDir, "build", "go", `${short(shas.go)}-${short(shas["go-framework"])}`);
  const hit = options.rebuild ? null : cacheHit(dir, shas.go, shas["go-framework"]);
  if (hit) return { starterSha: shas.go, binary: hit.binary, fromCache: true, seconds: 0 };

  const started = Date.now();
  log(`Building laravel/go ${short(shas.go)} against go-framework ${short(shas["go-framework"])}…`);
  rmSync(dir, { recursive: true, force: true });
  const appDir = path.join(dir, "app");
  const frameworkDir = path.join(dir, "framework");
  await extract(path.join(upstreamDir, "go"), shas.go, appDir);
  await extract(path.join(upstreamDir, "go-framework"), shas["go-framework"], frameworkDir);

  const frameworkModule = /^module\s+(\S+)/m.exec(readFileSync(path.join(frameworkDir, "go.mod"), "utf8"))?.[1];
  if (!frameworkModule) throw new Error("Could not read the module path from go-framework/go.mod.");

  const env = { ...(process.env as Record<string, string>), GOFLAGS: "-mod=mod", GOTOOLCHAIN: "local" };
  await runOrThrow(["go", "mod", "edit", `-replace=${frameworkModule}=../framework`], { cwd: appDir, env });
  const binary = path.join(dir, "app-bin");
  await runOrThrow(["go", "build", "-o", binary, "."], { cwd: appDir, env });
  writeFileSync(path.join(dir, ".built.json"), `${JSON.stringify({ starterSha: shas.go, frameworkSha: shas["go-framework"], binary } satisfies Marker, null, 2)}\n`);
  return { starterSha: shas.go, binary, fromCache: false, seconds: (Date.now() - started) / 1000 };
}
