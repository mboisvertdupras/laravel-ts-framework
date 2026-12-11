import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  repository?: unknown;
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
  exports?: Record<string, unknown>;
  bin?: Record<string, string>;
  files?: string[];
  scripts?: Record<string, string>;
}

export interface PackageNode {
  dir: string;
  dirPath: string;
  manifestPath: string;
  manifest: PackageManifest;
}

export function runSync(cmd: string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

export function loadPackages(packagesDir: string): Map<string, PackageNode> {
  const map = new Map<string, PackageNode>();
  for (const dir of readdirSync(packagesDir).sort()) {
    const dirPath = path.join(packagesDir, dir);
    const manifestPath = path.join(dirPath, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
    map.set(manifest.name, { dir, dirPath, manifestPath, manifest });
  }
  return map;
}

export function topologicalOrder(packages: Map<string, PackageNode>): PackageNode[] {
  const remaining = new Map<string, Set<string>>();
  for (const [name, node] of packages) {
    const internalDeps = new Set<string>();
    for (const depName of Object.keys(node.manifest.dependencies ?? {})) {
      if (packages.has(depName)) {
        internalDeps.add(depName);
      }
    }
    remaining.set(name, internalDeps);
  }

  const ordered: PackageNode[] = [];
  const resolved = new Set<string>();

  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => [...deps].every((d) => resolved.has(d)))
      .map(([name]) => name)
      .sort();

    if (ready.length === 0) {
      throw new Error(`Circular internal package dependency detected among: ${[...remaining.keys()].join(", ")}`);
    }

    for (const name of ready) {
      resolved.add(name);
      ordered.push(packages.get(name)!);
      remaining.delete(name);
    }
  }

  return ordered;
}

// In the repository every entry point is a TypeScript file under src/ (Bun, the workspace and the
// starter's local link run from source). The published package ships the compiled dist/ instead.
const srcToDist = (p: string, ext: string) => p.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, ext);

/** The package.json that goes into the tarball: exports, bin and files point at dist/, scripts are dropped. */
export function publishedManifest(manifest: PackageManifest): PackageManifest {
  const out: PackageManifest = { ...manifest };

  if (manifest.exports) {
    out.exports = {};
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      if (typeof target === "string" && target.startsWith("./src/") && target.endsWith(".ts")) {
        out.exports[subpath] = { types: srcToDist(target, ".d.ts"), default: srcToDist(target, ".js") };
      } else if (target === "./package.json") {
        out.exports[subpath] = target;
      } else {
        throw new Error(`${manifest.name}: unsupported exports entry "${subpath}": ${JSON.stringify(target)}`);
      }
    }
  }

  if (manifest.bin) {
    out.bin = Object.fromEntries(Object.entries(manifest.bin).map(([name, target]) => [name, srcToDist(target, ".js")]));
  }

  if (manifest.files) {
    out.files = manifest.files.map((file) => (file === "src" ? "dist" : file));
  }

  delete out.scripts;
  return out;
}

/**
 * Compiles src/ to dist/ (JS and .d.ts) with tsc, using the package's own tsconfig.json for `types` and `lib`.
 * Sibling packages resolve to their already-built dist/index.d.ts, so call this in topological order.
 * `module: nodenext` makes tsc reject relative imports without a file extension, which Node ESM cannot resolve.
 */
export function buildPackage(node: PackageNode, root: string): void {
  const distDir = path.join(node.dirPath, "dist");
  const buildConfig = path.join(node.dirPath, "tsconfig.build.json");
  rmSync(distDir, { recursive: true, force: true });
  writeFileSync(
    buildConfig,
    `${JSON.stringify(
      {
        extends: "./tsconfig.json",
        compilerOptions: {
          noEmit: false,
          declaration: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          rootDir: "src",
          outDir: "dist",
          paths: { "@tamarak/laravel-ts-*": ["../*/dist/index.d.ts"] },
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    )}\n`,
  );
  try {
    const tsc = path.join(root, "node_modules/typescript/lib/tsc.js");
    const res = runSync([process.execPath, tsc, "-p", buildConfig], node.dirPath);
    if (res.exitCode !== 0) {
      throw new Error(`Building ${node.manifest.name} failed:\n${res.stdout}${res.stderr}`);
    }
  } finally {
    rmSync(buildConfig, { force: true });
  }
  for (const target of Object.values(node.manifest.bin ?? {})) {
    chmodSync(path.join(node.dirPath, srcToDist(target, ".js")), 0o755);
  }
}

export function buildAll(order: readonly PackageNode[], root: string): void {
  for (const node of order) buildPackage(node, root);
}

function tarballName(name: string, version: string): string {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/** Everything the published manifest points at must be in the tarball, and no TypeScript source may be. */
function assertTarballContents(node: PackageNode, files: ReadonlySet<string>, packed: PackageManifest): void {
  const missing: string[] = [];
  const need = (target: string) => {
    if (!files.has(`package/${target.replace(/^\.\//, "")}`)) missing.push(target);
  };
  for (const target of Object.values(packed.exports ?? {})) {
    if (typeof target === "string") need(target);
    else for (const file of Object.values(target as Record<string, string>)) need(file);
  }
  for (const target of Object.values(packed.bin ?? {})) need(target);
  if (missing.length > 0) {
    throw new Error(`${node.manifest.name}: tarball is missing ${missing.join(", ")}`);
  }
  const source = [...files].filter((f) => f.startsWith("package/src/"));
  if (source.length > 0) {
    throw new Error(`${node.manifest.name}: tarball contains TypeScript source (${source[0]}, ...)`);
  }
}

/**
 * Builds a package, swaps in the published manifest, packs it with `bun pm pack` (which rewrites "workspace:*"
 * to the version) and checks the tarball. The repository manifest is always restored.
 */
export function packPackage(node: PackageNode, version: string, outDir: string, root: string): string {
  buildPackage(node, root);
  const repoManifest = readFileSync(node.manifestPath, "utf8");
  writeFileSync(node.manifestPath, `${JSON.stringify(publishedManifest(JSON.parse(repoManifest)), null, 2)}\n`);
  try {
    const pack = runSync(["bun", "pm", "pack", "--destination", outDir], node.dirPath);
    if (pack.exitCode !== 0) {
      throw new Error(`Packing ${node.manifest.name} failed:\n${pack.stderr || pack.stdout}`);
    }
  } finally {
    writeFileSync(node.manifestPath, repoManifest);
  }

  const tarball = path.join(outDir, tarballName(node.manifest.name, version));
  if (!existsSync(tarball)) {
    throw new Error(`Expected tarball ${tarball} after packing ${node.manifest.name}.`);
  }
  const listing = runSync(["tar", "-tzf", tarball], outDir);
  const extracted = runSync(["tar", "-xzOf", tarball, "package/package.json"], outDir);
  if (listing.exitCode !== 0 || extracted.exitCode !== 0) {
    throw new Error(`Cannot read ${tarball}:\n${listing.stderr}${extracted.stderr}`);
  }
  const packed = JSON.parse(extracted.stdout) as PackageManifest;
  if (packed.version !== version) {
    throw new Error(`${node.manifest.name}: tarball version is ${packed.version}, expected ${version}.`);
  }
  for (const [dep, range] of Object.entries(packed.dependencies ?? {})) {
    if (range.startsWith("workspace:")) {
      throw new Error(`${node.manifest.name}: tarball still depends on ${dep}@${range}.`);
    }
  }
  assertTarballContents(node, new Set(listing.stdout.split("\n").filter(Boolean)), packed);
  return tarball;
}

/** Packs every package in dependency order. Returns package name -> tarball path. */
export function packAll(order: readonly PackageNode[], version: string, outDir: string, root: string): Map<string, string> {
  mkdirSync(outDir, { recursive: true });
  const tarballs = new Map<string, string>();
  for (const node of order) {
    tarballs.set(node.manifest.name, packPackage(node, version, outDir, root));
  }
  return tarballs;
}
