// Installs the packed tarballs into throwaway consumer projects and proves each target works:
// Node, Bun, TypeScript (nodenext + bundler), the CLI bin and Cloudflare Workers.
// Nothing @tamarak/* comes from the registry: every one of them is overridden with its local tarball.
//
//   bun run scripts/smoke-packed.ts [--only node,bun,types,cli,workers] [--skip-wrangler-dev] [--keep] [--root <dir>]
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadPackages, packAll, topologicalOrder } from "./packages";

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const ROOT = path.resolve(option("--root") ?? path.join(import.meta.dir, ".."));
const targets = new Set((option("--only") ?? "node,bun,types,cli,workers").split(","));
const WRANGLER_PORT = 18201;

type Env = Record<string, string>;

let workDir = "";

function section(title: string) {
  console.log(`\n── ${title} ${"─".repeat(Math.max(3, 70 - title.length))}`);
}

/** Runs a command, prints it and its output, and fails unless it exits 0. Returns stdout + stderr. */
async function sh(cmd: string[], cwd: string, opts: { env?: Env; expect?: RegExp[]; allowFailure?: boolean; quiet?: boolean } = {}) {
  console.log(`$ ${cmd.join(" ")}   (in ${path.relative(workDir, cwd) || "."})`);
  const proc = Bun.spawn(cmd, { cwd, env: { ...process.env, ...opts.env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const out = `${stdout}${stderr}`.trimEnd();
  const lines = out.split("\n");
  if (opts.quiet) console.log(`  (output hidden, ${lines.length} lines)`);
  else console.log((lines.length > 40 ? ["  ...", ...lines.slice(-40)] : lines).map((l) => `  ${l}`).join("\n"));
  if (code !== 0 && !opts.allowFailure) throw new Error(`Command failed with exit code ${code}: ${cmd.join(" ")}`);
  for (const pattern of opts.expect ?? []) {
    if (!pattern.test(out)) throw new Error(`Output of \`${cmd.join(" ")}\` did not match ${pattern}`);
  }
  return { code, out };
}

// ---- consumer projects -------------------------------------------------------------------------------------

function writeConsumer(name: string, tarballs: Map<string, string>, extra: Record<string, unknown> = {}): string {
  const dir = path.join(workDir, "consumers", name);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  const specs = Object.fromEntries([...tarballs].map(([pkg, file]) => [pkg, `file:${file}`]));
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `smoke-${name}`, private: true, type: "module", dependencies: specs, overrides: specs, ...extra }, null, 2),
  );
  return dir;
}

// Imports every export of every installed @tamarak package, which loads every compiled file of each one.
const IMPORT_ALL = `
import { readdirSync, readFileSync } from "node:fs";
const skip = new Set((process.argv[2] ?? "").split(",").filter(Boolean));
let entries = 0, packages = 0;
for (const dir of readdirSync("node_modules/@tamarak").sort()) {
  if (skip.has(dir)) { console.log("skipped", dir); continue; }
  const { exports } = JSON.parse(readFileSync(\`node_modules/@tamarak/\${dir}/package.json\`, "utf8"));
  packages++;
  for (const sub of Object.keys(exports)) {
    if (sub === "./package.json") continue;
    await import(\`@tamarak/\${dir}\${sub.slice(1)}\`);
    entries++;
  }
}
console.log(\`imported \${entries} entry points from \${packages} packages\`);
`;

const ENV_SCHEMA = `{
  "~standard": {
    version: 1,
    vendor: "smoke",
    validate(value) {
      const env = value && typeof value === "object" ? value : {};
      return { value: { APP_NAME: typeof env.APP_NAME === "string" ? env.APP_NAME : "Smoke" } };
    },
  },
}`;

function appSource(runtime: string, extraImports: string, serve: string): string {
  return `import { bootApp, defineApp } from "@tamarak/laravel-ts";
import { createHttpApplication, json } from "@tamarak/laravel-ts/http";
import { defineMigration } from "@tamarak/laravel-ts/db";
${extraImports}

const app = defineApp({
  env: ${ENV_SCHEMA},
  schema: {},
  services: () => ({}),
  routes: {
    web(web) {
      web.get("/hello", (ctx) => json({ runtime: "${runtime}", app: ctx.env.APP_NAME }));
    },
  },
});

${serve}
console.log("@tamarak/laravel-ts/db defineMigration is", typeof defineMigration);
`;
}

const NODE_MAIN = appSource(
  "node",
  `import { NodePasswordHasher, serveNode } from "@tamarak/laravel-ts-runtime-node";`,
  `const hasher = new NodePasswordHasher();
const adapter = { name: "node", env: { APP_NAME: "Smoke" }, db: {}, hasher };
const kernel = createHttpApplication(await bootApp(app, adapter));
const res = await kernel.fetch(new Request("http://localhost/hello"));
console.log("kernel fetch /hello ->", res.status, await res.text());
console.log("kernel fetch /missing ->", (await kernel.fetch(new Request("http://localhost/missing"))).status);
console.log("scrypt hash verifies:", await hasher.verify("pw", await hasher.hash("pw")));

const running = await serveNode(app, { port: 0, env: { APP_NAME: "Smoke" }, registerSignalHandlers: false });
const over = await fetch(\`http://127.0.0.1:\${running.port}/hello\`);
console.log(\`node:http server on :\${running.port} ->\`, over.status, await over.text());
await running.stop();`,
);

const BUN_MAIN = appSource(
  "bun",
  `import { createBunRuntime, serveBun } from "@tamarak/laravel-ts-runtime-bun";`,
  `const { adapter, sqlite } = createBunRuntime({ schema: {}, sqliteFilename: ":memory:", env: { APP_NAME: "Smoke" } });
const kernel = createHttpApplication(await bootApp(app, adapter));
const res = await kernel.fetch(new Request("http://localhost/hello"));
console.log("kernel fetch /hello ->", res.status, await res.text());
console.log("kernel fetch /missing ->", (await kernel.fetch(new Request("http://localhost/missing"))).status);
sqlite.close();

const running = await serveBun(app, { port: 0, sqliteFilename: ":memory:", env: { APP_NAME: "Smoke" }, registerSignalHandlers: false });
const over = await fetch(\`http://127.0.0.1:\${running.server.port}/hello\`);
console.log(\`Bun.serve on :\${running.server.port} ->\`, over.status, await over.text());
await running.stop();`,
);

const ENTRY_OK = (runtime: string) => [
  new RegExp(`kernel fetch /hello -> 200 .*"runtime":"${runtime}".*"app":"Smoke"`),
  /kernel fetch \/missing -> 404/,
  / on :\d+ -> 200 .*"runtime":/,
  /defineMigration is function/,
  /imported \d+ entry points from \d+ packages/,
];

// ---- targets -----------------------------------------------------------------------------------------------

async function smokeNode(tarballs: Map<string, string>) {
  section("Node: ESM app against the installed tarballs");
  const dir = writeConsumer("node", tarballs, {
    devDependencies: { typescript: "^5.8.0", "@types/node": "^22.0.0" },
  });
  await sh(["npm", "install", "--no-audit", "--no-fund", "--loglevel=error"], dir);
  writeFileSync(path.join(dir, "main.mjs"), NODE_MAIN);
  writeFileSync(path.join(dir, "import-all.mjs"), IMPORT_ALL);
  await sh(["node", "--version"], dir);
  // The CLI and runtime-bun import bun:* modules, so they are covered by the Bun target.
  await sh(["node", "main.mjs"], dir, { expect: ENTRY_OK("node").slice(0, 4) });
  await sh(["node", "import-all.mjs", "laravel-ts-cli,laravel-ts-runtime-bun"], dir, { expect: [/imported \d+ entry points/] });
  return dir;
}

async function smokeTypes(dir: string) {
  section("Types: tsc --noEmit under nodenext and bundler");
  const good = `import { defineApp, minutes, FakeClock, type Duration } from "@tamarak/laravel-ts";
import { json, type RequestContext } from "@tamarak/laravel-ts/http";
import { defineMigration } from "@tamarak/laravel-ts/db";
import { NodePasswordHasher } from "@tamarak/laravel-ts-runtime-node";

export const d: Duration = minutes(5);
export const clock = new FakeClock();
export const hash: Promise<string> = new NodePasswordHasher().hash("x");
export const handler = (ctx: RequestContext) => json({ env: ctx.env });
export const exported = { defineApp, defineMigration };
`;
  // Each line must fail: the first is a wrong type, the second a name the package does not export.
  const bad = `import { minutes } from "@tamarak/laravel-ts";
import { notExported } from "@tamarak/laravel-ts/http";
export const n: number = minutes(5);
`;
  writeFileSync(path.join(dir, "types-good.ts"), good);
  writeFileSync(path.join(dir, "types-bad.ts"), bad);
  const tsc = path.join(dir, "node_modules/.bin/tsc");
  for (const [mode, module] of [["nodenext", "nodenext"], ["bundler", "esnext"]] as const) {
    console.log(`\n# moduleResolution: ${mode}`);
    const compilerOptions = { target: "es2022", module, moduleResolution: mode, strict: true, noEmit: true, lib: ["es2022"], types: ["node"] };
    for (const [name, file, skipLibCheck] of [[`${mode}`, "types-good.ts", true], [`${mode}.bad`, "types-bad.ts", true], [`${mode}.lib`, "types-good.ts", false]] as const) {
      writeFileSync(path.join(dir, `tsconfig.${name}.json`), JSON.stringify({ compilerOptions: { ...compilerOptions, skipLibCheck }, files: [file] }));
    }
    await sh([tsc, "-p", `tsconfig.${mode}.json`, "--pretty", "false"], dir);
    console.log("  (clean: the typed API in types-good.ts compiles)");
    // A deliberate error must be reported, which proves the declarations are real types rather than `any`.
    await sh([tsc, "-p", `tsconfig.${mode}.bad.json`, "--pretty", "false"], dir, {
      allowFailure: true,
      expect: [/types-bad\.ts\(2,10\): error TS2305/, /types-bad\.ts\(3,14\): error TS2322: Type 'Duration' is not assignable to type 'number'/],
    });
    // With skipLibCheck off, an error inside our own declaration files (unresolved names, bad imports) fails the run.
    // Errors inside third-party packages such as drizzle-orm are not ours and are ignored.
    const lib = await sh([tsc, "-p", `tsconfig.${mode}.lib.json`, "--pretty", "false"], dir, { allowFailure: true, quiet: true });
    const ours = lib.out.split("\n").filter((line) => /node_modules\/@tamarak\/.*error TS/.test(line));
    if (ours.length > 0) throw new Error(`Errors in the published declaration files (${mode}):\n${ours.join("\n")}`);
    console.log(`  (no errors in @tamarak/* declaration files with skipLibCheck off; ${lib.out.split("\n").filter((l) => l.includes("error TS")).length} third-party errors ignored)`);
  }
}

async function smokeBun(tarballs: Map<string, string>) {
  section("Bun: app against the installed tarballs");
  const dir = writeConsumer("bun", tarballs, { scripts: { laravel: "laravel" } });
  await sh(["bun", "install", "--silent"], dir);
  writeFileSync(path.join(dir, "main.mjs"), BUN_MAIN);
  writeFileSync(path.join(dir, "import-all.mjs"), IMPORT_ALL);
  await sh(["bun", "--version"], dir);
  await sh(["bun", "main.mjs"], dir, { expect: ENTRY_OK("bun").slice(0, 4) });
  await sh(["bun", "import-all.mjs"], dir, { expect: [/imported \d+ entry points from 17 packages/] });
  return dir;
}

async function smokeCli(dir: string) {
  section("CLI: the installed `laravel` bin");
  const bin = path.join(dir, "node_modules/@tamarak/laravel-ts-cli/dist/bin.js");
  const first = readFileSync(bin, "utf8").split("\n")[0];
  if (first !== "#!/usr/bin/env bun") throw new Error(`dist/bin.js must start with the bun shebang, found: ${first}`);
  await sh(["ls", "-l", "node_modules/.bin/laravel", "node_modules/@tamarak/laravel-ts-cli/dist/bin.js"], dir, {
    expect: [/-rwx.*dist\/bin\.js/],
  });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(
    path.join(dir, "src/app.ts"),
    `import { defineApp } from "@tamarak/laravel-ts";
import { json } from "@tamarak/laravel-ts/http";

export const appConfig = defineApp({
  env: ${ENV_SCHEMA},
  schema: {},
  services: () => ({}),
  routes: {
    web(web: any) {
      web.get("/hello", () => json({ ok: true })).name("hello");
    },
    health: "/up",
  },
});
`,
  );
  await sh(["bun", "run", "laravel", "--help"], dir, { expect: [/Available commands:/, /route:list/] });
  await sh(["bunx", "laravel", "route:list"], dir, { expect: [/GET\s+\/hello\s+hello/, /GET\s+\/up/] });
  await sh(["./node_modules/.bin/laravel", "check"], dir, { expect: [/Guardrails check passed/] });
}

async function smokeWorkers(tarballs: Map<string, string>) {
  section("Workers: wrangler bundle and local request");
  const dir = writeConsumer("worker", tarballs);
  await sh(["npm", "install", "--no-audit", "--no-fund", "--loglevel=error"], dir);
  writeFileSync(
    path.join(dir, "src/index.mjs"),
    `import { defineApp } from "@tamarak/laravel-ts";
import { json } from "@tamarak/laravel-ts/http";
import { toCloudflareWorker } from "@tamarak/laravel-ts-runtime-cloudflare";

const app = defineApp({
  env: ${ENV_SCHEMA},
  schema: {},
  services: () => ({}),
  routes: {
    web(web) {
      web.get("/hello", (ctx) => json({ runtime: "workers", app: ctx.env.APP_NAME }));
    },
  },
});

export default toCloudflareWorker(app, { database: (env) => ({ driver: "d1", binding: env.DB }) });
`,
  );
  writeFileSync(
    path.join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "laravel-ts-smoke",
      main: "src/index.mjs",
      compatibility_date: "2025-06-01",
      vars: { APP_NAME: "Smoke" },
      d1_databases: [{ binding: "DB", database_name: "smoke", database_id: "00000000-0000-0000-0000-000000000000" }],
    }),
  );
  const env = { CI: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG: "log" };

  await sh(["bunx", "wrangler@latest", "--version"], dir, { env });
  const outdir = path.join(dir, "bundle");
  await sh(["bunx", "wrangler@latest", "deploy", "--dry-run", "--outdir", outdir], dir, { env, expect: [/--dry-run: exiting now/i] });
  const bundle = path.join(outdir, "index.js");
  if (!existsSync(bundle)) throw new Error(`wrangler did not write ${bundle}`);
  const code = readFileSync(bundle, "utf8");
  const leaked = [...new Set(code.match(/from\s*["'](bun:|node:|cloudflare:)[^"']*["']/g) ?? [])];
  console.log(`bundle: ${(code.length / 1024).toFixed(0)} KiB, contains toCloudflareWorker route "/hello": ${code.includes('"/hello"')}`);
  console.log(`runtime-specific imports left in the bundle: ${leaked.length === 0 ? "none" : leaked.join(", ")}`);
  if (!code.includes('"/hello"')) throw new Error("The wrangler bundle does not contain the app code.");
  if (leaked.some((s) => /bun:/.test(s))) throw new Error(`The Worker bundle imports Bun modules: ${leaked.join(", ")}`);

  if (args.includes("--skip-wrangler-dev")) {
    console.log("wrangler dev skipped (--skip-wrangler-dev)");
    return;
  }
  console.log(`\n$ bunx wrangler@latest dev --port ${WRANGLER_PORT}   (in ${path.relative(workDir, dir)})`);
  const dev = Bun.spawn(["bunx", "wrangler@latest", "dev", "--port", String(WRANGLER_PORT), "--ip", "127.0.0.1"], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const log: string[] = [];
  for (const stream of [dev.stdout, dev.stderr]) {
    void (async () => {
      for await (const chunk of stream) log.push(new TextDecoder().decode(chunk));
    })();
  }
  try {
    const deadline = Date.now() + 90_000;
    let res: Response | undefined;
    while (Date.now() < deadline && !res) {
      if (dev.exitCode !== null) throw new Error(`wrangler dev exited early (${dev.exitCode}):\n${log.join("")}`);
      res = await fetch(`http://127.0.0.1:${WRANGLER_PORT}/hello`).catch(() => undefined);
      if (!res) await Bun.sleep(500);
    }
    if (!res) throw new Error(`wrangler dev did not answer within 90s:\n${log.join("")}`);
    const body = await res.text();
    console.log(`  GET http://127.0.0.1:${WRANGLER_PORT}/hello -> ${res.status} ${body}`);
    if (res.status !== 200 || !/"runtime":"workers".*"app":"Smoke"/.test(body)) {
      throw new Error(`Unexpected response from wrangler dev:\n${log.join("")}`);
    }
    const missing = await fetch(`http://127.0.0.1:${WRANGLER_PORT}/missing`);
    console.log(`  GET http://127.0.0.1:${WRANGLER_PORT}/missing -> ${missing.status}`);
    if (missing.status !== 404) throw new Error(`Expected 404 for /missing, got ${missing.status}`);
  } finally {
    dev.kill("SIGTERM");
    await Promise.race([dev.exited, Bun.sleep(5_000)]);
    if (dev.exitCode === null) dev.kill("SIGKILL");
  }
}

// ---- main --------------------------------------------------------------------------------------------------

async function main() {
  workDir = mkdtempSync(path.join(tmpdir(), "laravel-ts-smoke-"));
  console.log(`Work directory: ${workDir}`);
  try {
    section("Pack: build every package and pack it exactly as a release does");
    const order = topologicalOrder(loadPackages(path.join(ROOT, "packages")));
    const version = order.find((n) => n.dir === "laravel-ts")!.manifest.version;
    const tarballs = packAll(order, version, path.join(workDir, "tarballs"), ROOT);
    console.log(`Packed ${tarballs.size} tarballs at ${version}:`);
    for (const [name, file] of tarballs) console.log(`  ${name}  ${path.basename(file)}`);

    let nodeDir: string | undefined;
    if (targets.has("node") || targets.has("types")) nodeDir = await smokeNode(tarballs);
    if (targets.has("types")) await smokeTypes(nodeDir!);
    if (targets.has("bun") || targets.has("cli")) {
      const bunDir = await smokeBun(tarballs);
      if (targets.has("cli")) await smokeCli(bunDir);
    }
    if (targets.has("workers")) await smokeWorkers(tarballs);

    console.log(`\nSmoke test passed: ${[...targets].join(", ")}.`);
  } finally {
    if (args.includes("--keep")) console.log(`Kept ${workDir}`);
    else rmSync(workDir, { recursive: true, force: true });
  }
}

await main().catch((err) => {
  console.error(`\nSmoke test FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
