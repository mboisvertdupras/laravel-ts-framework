import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { FakeClock, bootApp, defineApp, defineInput, minutes } from "@tamarak/laravel-ts-core";
import { createHttpApplication, json } from "@tamarak/laravel-ts-http";
import {
  NodeLocalStorageDisk,
  NodePasswordHasher,
  NodeProcessRunner,
  createNodeRequestListener,
} from "../src";

describe("@tamarak/laravel-ts-runtime-node Adapter", () => {
  test("NodePasswordHasher, NodeProcessRunner, NodeLocalStorageDisk & createNodeRequestListener work cleanly", async () => {
    const hasher = new NodePasswordHasher();
    const hash = await hasher.hash("node-secret-pw");
    expect(hash).toStartWith("scrypt$");
    expect(await hasher.verify("node-secret-pw", hash)).toBe(true);
    expect(await hasher.verify("wrong-pw", hash)).toBe(false);

    const runner = new NodeProcessRunner();
    const out = await runner.run(["node", "-e", "console.log('hi-node')"]);
    expect(out.successful).toBe(true);
    expect(out.stdout.trim()).toBe("hi-node");

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "laravel-node-storage-"));
    try {
      const clock = new FakeClock();
      const disk = new NodeLocalStorageDisk("local", tmpDir, "node-key-must-be-32-chars-minimum", clock);
      await disk.put("hello/world.txt", "node fs data");
      expect(await disk.exists("hello/world.txt")).toBe(true);
      expect(await disk.getText("hello/world.txt")).toBe("node fs data");
      expect((await disk.stat("hello/world.txt"))?.size).toBe(12);
      expect(await disk.deleteDirectory("hello/world.txt")).toBe(false);
      expect(await disk.exists("hello/world.txt")).toBe(true);
      expect(await disk.list()).toEqual(["hello/world.txt"]);
      const signed = await disk.temporaryUrl("hello/world.txt", minutes(5));
      expect(signed).toContain("signature=");
      expect(await disk.delete("hello/world.txt")).toBe(true);
      expect(await disk.deleteDirectory("hello")).toBe(true);

      const appDef = defineApp({
        env: {
          "~standard": {
            version: 1 as const,
            vendor: "test",
            types: undefined as unknown as {
              input: { APP_NAME?: string };
              output: { APP_NAME: string };
            },
            validate: (v: unknown) => {
              const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
              return { value: { APP_NAME: typeof o.APP_NAME === "string" ? o.APP_NAME : "NodeApp" } };
            },
          },
        },
        schema: {},
        services: () => ({}),
        routes: {
          web(web) {
            web.get("/hello", (ctx) => json({ runtime: "node", app: ctx.env.APP_NAME }));
          },
        },
      });

      const booted = await bootApp(appDef, {
        name: "node",
        env: { APP_NAME: "Laravel Node" },
        db: {},
        hasher,
        process: runner,
      });
      const listener = createNodeRequestListener(createHttpApplication(booted));

      const mockReq = Object.assign(Readable.from([]), {
        method: "GET",
        url: "/hello",
        headers: { host: "localhost:3000" },
      }) as any;

      const resHeaders: Record<string, string | string[]> = {};
      let resBody = "";
      let statusCode = 0;
      await new Promise<void>((resolve) => {
        const mockRes = {
          set statusCode(code: number) {
            statusCode = code;
          },
          get statusCode() {
            return statusCode;
          },
          setHeader(k: string, v: string | string[]) {
            resHeaders[k.toLowerCase()] = v;
          },
          end(chunk?: Buffer | string) {
            resBody = chunk ? Buffer.from(chunk).toString("utf8") : "";
            resolve();
          },
        } as any;
        void listener(mockReq, mockRes);
      });

      expect(statusCode).toBe(200);
      expect(JSON.parse(resBody)).toEqual({ runtime: "node", app: "Laravel Node" });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a request body streams into the kernel, and a stalled one gets a 408 (SERVER_BODY_TIMEOUT)", async () => {
    const Echo = defineInput({
      authorize: "anyone",
      schema: {
        "~standard": {
          version: 1 as const,
          vendor: "test",
          types: undefined as unknown as { input: unknown; output: unknown },
          validate: (value: unknown) => ({ value }),
        },
      },
    });
    const appDef = defineApp({
      env: {
        "~standard": {
          version: 1 as const,
          vendor: "test",
          types: undefined as unknown as { input: Record<string, unknown>; output: Record<string, unknown> },
          validate: (v: unknown) => ({ value: (v && typeof v === "object" ? v : {}) as Record<string, unknown> }),
        },
      },
      schema: {},
      services: () => ({}),
      routes: {
        api(api) {
          api.post("/echo", async (ctx) => json({ body: await ctx.validate(Echo) }));
        },
      },
    });
    const booted = await bootApp(appDef, { name: "node", env: { SERVER_BODY_TIMEOUT: "0.1" }, db: {} });
    const server = http.createServer(createNodeRequestListener(createHttpApplication(booted, { skipCsrf: true })));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const send = (writeBody: (req: http.ClientRequest) => void) =>
      new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, path: "/api/echo", method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked" } },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body, connection: res.headers.connection }));
          },
        );
        req.on("error", reject);
        writeBody(req);
      });

    try {
      const ok = await send((req) => {
        req.write('{"a":');
        req.end("1}");
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toEqual({ body: { a: 1 } });

      const stalled = await send((req) => {
        req.write('{"a":');
        // Never ends the body.
      });
      expect(stalled.status).toBe(408);
      expect(JSON.parse(stalled.body)).toEqual({ message: "The request body took too long to arrive." });
      expect(stalled.connection).toBe("close");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
