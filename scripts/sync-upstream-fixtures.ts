/**
 * Re-copies Laravel's upstream validation behaviour fixtures into
 * packages/core/tests/fixtures/upstream/ byte for byte, from local clones of the
 * official Rust and Go frameworks, and rewrites SOURCE.json.
 *
 *   bun run scripts/sync-upstream-fixtures.ts \
 *     --rust-sha <sha> --go-sha <sha> \
 *     [--cache ~/.cache/laravel-ts-upstream]
 *
 * Files are read with `git show <sha>:<path>` so they match the synced SHA whatever
 * is checked out in the clone. The clones are never modified.
 *
 * After syncing, run `bun run conformance:validation --write` to re-evaluate the
 * fixtures and review the classification diff.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface Source {
  readonly id: "rust" | "go";
  readonly repo: string;
  readonly clone: string;
  /** Directory in the upstream repo and the glob-like matcher for fixture files. */
  readonly dir: string;
  readonly matches: (name: string) => boolean;
}

const root = resolve(import.meta.dir, "..");
const outRoot = join(root, "packages/core/tests/fixtures/upstream");

const SOURCES: readonly Source[] = [
  {
    id: "rust",
    repo: "laravel/rust-framework",
    clone: "rust-framework",
    dir: "tests/fixtures",
    matches: (name) => /^validation.*\.json$/.test(name) || name === "validation-coverage.md",
  },
  {
    id: "go",
    repo: "laravel/go-framework",
    clone: "go-framework",
    dir: "validation/rule/testdata",
    matches: (name) => name.endsWith(".json"),
  },
];

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function git(clone: string, ...args: string[]): Buffer {
  return execFileSync("git", ["-C", clone, ...args], { maxBuffer: 256 * 1024 * 1024 });
}

const cache = (arg("cache") ?? join(homedir(), ".cache/laravel-ts-upstream")).replace(/^~/, homedir());
const shas: Record<Source["id"], string | undefined> = { rust: arg("rust-sha"), go: arg("go-sha") };

const manifest: {
  generatedBy: string;
  sources: Record<string, { repo: string; sha: string; directory: string }>;
  files: Array<{ source: string; repo: string; sha: string; path: string; destination: string; bytes: number; sha256: string }>;
} = { generatedBy: "scripts/sync-upstream-fixtures.ts", sources: {}, files: [] };

for (const source of SOURCES) {
  const sha = shas[source.id];
  if (!sha) throw new Error(`Missing --${source.id}-sha`);
  const clone = join(cache, source.clone);
  if (!existsSync(clone)) throw new Error(`No clone at ${clone}`);
  const fullSha = git(clone, "rev-parse", "--verify", `${sha}^{commit}`).toString().trim();
  manifest.sources[source.id] = { repo: source.repo, sha: fullSha, directory: source.dir };

  const names = git(clone, "ls-tree", "--name-only", fullSha, `${source.dir}/`)
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((path) => path.slice(source.dir.length + 1))
    .filter(source.matches)
    .sort();
  if (names.length === 0) throw new Error(`No fixtures found in ${source.repo}@${fullSha}:${source.dir}`);

  const destinationDir = join(outRoot, source.id);
  rmSync(destinationDir, { recursive: true, force: true });
  for (const name of names) {
    const path = `${source.dir}/${name}`;
    const bytes = git(clone, "show", `${fullSha}:${path}`);
    const destination = join(destinationDir, name);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
    manifest.files.push({
      source: source.id,
      repo: source.repo,
      sha: fullSha,
      path,
      destination: destination.slice(root.length + 1),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
}

writeFileSync(join(outRoot, "SOURCE.json"), `${JSON.stringify(manifest, null, 2)}\n`);

// Verify the copies against the manifest.
for (const file of manifest.files) {
  const actual = createHash("sha256").update(readFileSync(join(root, file.destination))).digest("hex");
  if (actual !== file.sha256) throw new Error(`Checksum mismatch for ${file.destination}`);
}
console.log(`Synced ${manifest.files.length} fixture files:`);
for (const [id, info] of Object.entries(manifest.sources)) console.log(`  ${id}: ${info.repo}@${info.sha}`);
