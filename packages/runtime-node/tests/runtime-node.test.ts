import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { FakeClock, bootApp, defineApp, minutes } from "@tamarak/laravel-ts-core";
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
});
