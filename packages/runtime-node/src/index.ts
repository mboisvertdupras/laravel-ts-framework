import { spawn } from "node:child_process";
import { randomBytes, scrypt as scryptCb, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { NodePgClient, NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  bootApp,
  createProcessResult,
  type AnyAppDefinition,
  type Clock,
  type Duration,
  type PasswordHasher,
  type ProcessOptions,
  type ProcessResult,
  type ProcessRunner,
  type RuntimeAdapter,
  type StorageDisk,
  type StorageStat,
} from "@tamarak/laravel-ts-core";
import { createHttpApplication } from "@tamarak/laravel-ts-http";
import { RuntimeStorageManager, createStorageTemporaryUrl } from "@tamarak/laravel-ts-storage";

const scryptAsync = promisify(scryptCb);

/**
 * Native Node.js scrypt PasswordHasher using `node:crypto`.
 */
export class NodePasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    const salt = randomBytes(16).toString("hex");
    const derived = (await scryptAsync(password, salt, 32)) as Buffer;
    return `scrypt$${salt}$${derived.toString("hex")}`;
  }

  async verify(password: string, hashed: string): Promise<boolean> {
    const parts = hashed.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") return false;
    const salt = parts[1]!;
    const expected = Buffer.from(parts[2]!, "hex");
    const actual = (await scryptAsync(password, salt, 32)) as Buffer;
    if (actual.length !== expected.length) return false;
    return nodeTimingSafeEqual(actual, expected);
  }
}

/**
 * Node.js child process runner backed by `node:child_process`.
 */
export class NodeProcessRunner implements ProcessRunner {
  async run(command: string | readonly string[], options: ProcessOptions = {}): Promise<ProcessResult> {
    const cmdStr = typeof command === "string" ? command : command.join(" ");
    const file = typeof command === "string" ? "sh" : command[0]!;
    const args = typeof command === "string" ? ["-c", command] : command.slice(1);

    return new Promise((resolve, reject) => {
      const child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: "pipe",
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();

      const timer = options.timeout
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, Math.max(1, options.timeout.milliseconds))
        : null;

      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`Process "${cmdStr}" timed out after ${options.timeout!.milliseconds}ms.`));
          return;
        }
        resolve(
          createProcessResult({
            command: cmdStr,
            exitCode: code ?? 1,
            stdout,
            stderr,
          }),
        );
      });
    });
  }
}

/**
 * Node.js local filesystem StorageDisk backed by `node:fs/promises`.
 */
export class NodeLocalStorageDisk implements StorageDisk {
  constructor(
    public readonly name: string,
    private readonly rootDir: string,
    private readonly appKey: string,
    private readonly clock: Clock,
    private readonly baseUrl?: string,
  ) {}

  private resolveSafePath(relPath: string): string {
    const clean = relPath.replace(/^\/+/, "");
    const resolved = path.resolve(this.rootDir, clean);
    const rootResolved = path.resolve(this.rootDir);
    if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved) {
      throw new Error(`Invalid storage path outside root: ${relPath}`);
    }
    return resolved;
  }

  async put(relPath: string, data: string | Uint8Array): Promise<void> {
    const target = this.resolveSafePath(relPath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  }

  async get(relPath: string): Promise<Uint8Array | null> {
    try {
      const buf = await readFile(this.resolveSafePath(relPath));
      return new Uint8Array(buf);
    } catch {
      return null;
    }
  }

  async getText(relPath: string): Promise<string | null> {
    try {
      return await readFile(this.resolveSafePath(relPath), "utf8");
    } catch {
      return null;
    }
  }

  async exists(relPath: string): Promise<boolean> {
    try {
      await stat(this.resolveSafePath(relPath));
      return true;
    } catch {
      return false;
    }
  }

  async delete(relPath: string): Promise<boolean> {
    const target = this.resolveSafePath(relPath);
    if (!(await this.exists(relPath))) return false;
    await rm(target, { force: true });
    return true;
  }

  async list(prefix = ""): Promise<string[]> {
    const rootResolved = path.resolve(this.rootDir);
    const cleanPrefix = prefix.replace(/^\/+/, "");
    const out: string[] = [];
    const walk = async (dir: string) => {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry);
        const s = await stat(full);
        if (s.isDirectory()) {
          await walk(full);
        } else {
          const rel = path.relative(rootResolved, full).replace(/\\/g, "/");
          if (rel.startsWith(cleanPrefix)) out.push(rel);
        }
      }
    };
    await walk(rootResolved);
    return out.sort();
  }

  temporaryUrl(relPath: string, expiresIn: Duration): Promise<string> {
    return createStorageTemporaryUrl(this.appKey, this.clock, this.name, relPath, expiresIn, this.baseUrl);
  }

  async stat(relPath: string): Promise<StorageStat | null> {
    try {
      const s = await stat(this.resolveSafePath(relPath));
      if (s.isDirectory()) return null;
      return {
        size: s.size,
        lastModified: s.mtime,
      };
    } catch {
      return null;
    }
  }

  async deleteDirectory(dirPath: string): Promise<boolean> {
    const clean = dirPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean) return false;
    const target = this.resolveSafePath(clean);
    const rootResolved = path.resolve(this.rootDir);
    if (target === rootResolved) return false;
    try {
      const s = await stat(target);
      if (!s.isDirectory()) {
        // Leave regular files alone (Go #242).
        return false;
      }
      await rm(target, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}

// The return type is spelled out: the inferred one leaks drizzle's unbound `TClient` into the emitted .d.ts.
export async function createNodePostgresDb<TSchema extends Record<string, unknown>>(
  pool: unknown,
  schema: TSchema,
): Promise<NodePgDatabase<TSchema> & { $client: NodePgClient }> {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  return drizzle(pool as any, { schema });
}

export function createNodeRequestListener(app: { fetch(request: Request): Promise<Response> }) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host ?? "localhost";
      const url = `http://${host}${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }

      const method = (req.method ?? "GET").toUpperCase();
      // The body streams into the kernel, which reads it under SERVER_BODY_TIMEOUT: a client that stalls
      // mid-upload gets a 408 instead of holding the request until the server's own timeout.
      const webReq = new Request(url, {
        method,
        headers,
        ...(method !== "GET" && method !== "HEAD"
          ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" }
          : {}),
      } as RequestInit);

      const webRes = await app.fetch(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        res.setHeader(key, value);
      });
      const setCookies = webRes.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        res.setHeader("set-cookie", setCookies);
      }
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : "Internal Server Error");
    }
  };
}

export async function serveNode<
  TSchema extends Record<string, unknown>,
  TServices,
  TUser = any,
>(
  definition: AnyAppDefinition<any, TServices, TUser> & { readonly schema: TSchema },
  options: {
    readonly port?: number;
    readonly db?: any;
    readonly storageRoot?: string;
    readonly env?: Record<string, unknown>;
    readonly registerSignalHandlers?: boolean;
    readonly idleTimeoutSeconds?: number;
  } = {},
) {
  const adapter: RuntimeAdapter<any, any> = {
    name: "node",
    env: options.env ?? (process.env as Record<string, unknown>),
    db: options.db ?? {},
    hasher: new NodePasswordHasher(),
    process: new NodeProcessRunner(),
  };

  const booted = await bootApp(definition, adapter);
  if (options.storageRoot) {
    const storage = new RuntimeStorageManager("local");
    storage.register("local", new NodeLocalStorageDisk("local", options.storageRoot, booted.appKey, booted.clock));
    booted.storage = storage;
  }
  const app = createHttpApplication(booted);

  const server = http.createServer(createNodeRequestListener(app));
  const envIdle = Number((booted.env as Record<string, unknown>)?.SERVER_IDLE_TIMEOUT ?? 75);
  const idleTimeoutSeconds =
    options.idleTimeoutSeconds ?? (Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : 75);
  const idleMs = idleTimeoutSeconds > 0 ? idleTimeoutSeconds * 1_000 : 0;
  server.keepAliveTimeout = idleMs;
  server.requestTimeout = idleMs;

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? Number(process.env.PORT ?? 3000), resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 3000);

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await booted.drainBackground();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  if (options.registerSignalHandlers !== false) {
    const onSig = () => {
      void stop();
    };
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);
  }

  return {
    server,
    port: actualPort,
    booted,
    http: app,
    stop,
  };
}
