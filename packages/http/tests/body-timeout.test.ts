import { describe, expect, test } from "bun:test";
import { defineInput } from "@tamarak/laravel-ts-core";
import { json } from "../src";
import { DEFAULT_BODY_TIMEOUT_SECONDS, readRequestBody, resolveBodyTimeoutMs } from "../src/body";
import { makeApp } from "./helpers";

const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const anything = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    types: undefined as unknown as { input: unknown; output: unknown },
    validate: (value: unknown) => ({ value }),
  },
};
const Echo = defineInput({ authorize: "anyone", schema: anything });

async function app(timeout: string | undefined) {
  let handled = 0;
  const http = await makeApp(
    {
      web(web) {
        web.post("/form", async (ctx) => {
          handled++;
          return json({ body: await ctx.validate(Echo) });
        });
      },
      api(api) {
        api.post("/data", async (ctx) => {
          handled++;
          return json({ body: await ctx.validate(Echo) });
        });
      },
    },
    { env: timeout === undefined ? {} : { SERVER_BODY_TIMEOUT: timeout } },
  );
  return { http, handled: () => handled };
}

/** A body that sends `first` and then stays silent until `finish` is called (or forever). */
function stalledBody(first: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(encoder.encode(first));
    },
  });
  return { stream, finish: (rest = "") => { if (rest) controller.enqueue(encoder.encode(rest)); controller.close(); } };
}

const post = (http: Awaited<ReturnType<typeof app>>["http"], path: string, body: ReadableStream<Uint8Array>, contentType: string) =>
  http.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": contentType },
      body,
      duplex: "half",
    } as RequestInit),
  );

describe("SERVER_BODY_TIMEOUT", () => {
  test("a form body that stalls fails with 408 before the handler runs", async () => {
    const { http, handled } = await app("0.05");
    const { stream } = stalledBody("a=1&b=");
    const started = performance.now();
    const res = await post(http, "/form", stream, "application/x-www-form-urlencoded");
    expect(res.status).toBe(408);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(handled()).toBe(0);
  });

  test("a multipart body that stalls fails with 408", async () => {
    const { http, handled } = await app("0.05");
    const { stream } = stalledBody('--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1');
    const res = await post(http, "/form", stream, "multipart/form-data; boundary=b");
    expect(res.status).toBe(408);
    expect(handled()).toBe(0);
  });

  test("an api JSON body that stalls fails with a JSON 408", async () => {
    const { http } = await app("0.05");
    const { stream } = stalledBody('{"a":');
    const res = await post(http, "/api/data", stream, "application/json");
    expect(res.status).toBe(408);
    expect(await res.json()).toEqual({ message: "The request body took too long to arrive." });
  });

  test("the limit is inactivity, not total time: a slow body that keeps sending completes", async () => {
    const { http } = await app("0.15");
    const pieces = ['{"n":', "1", "2", "3", "4", "}"];
    // Each piece is produced on demand after 60ms: the whole body takes ~360ms, but no gap passes 150ms.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sleep(60);
        const piece = pieces.shift();
        if (piece === undefined) controller.close();
        else controller.enqueue(encoder.encode(piece));
      },
    });
    const started = performance.now();
    const res = await post(http, "/api/data", body, "application/json");
    expect(performance.now() - started).toBeGreaterThan(150);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: { n: 1234 } });
  });

  test("SERVER_BODY_TIMEOUT=0 disables the limit", async () => {
    const { http } = await app("0");
    const { stream, finish } = stalledBody('{"a":');
    const pending = post(http, "/api/data", stream, "application/json");
    const outcome = await Promise.race([pending.then(() => "answered"), sleep(150).then(() => "waiting")]);
    expect(outcome).toBe("waiting");
    finish("1}");
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: { a: 1 } });
  });

  test("complete bodies are unaffected, including multipart", async () => {
    const { http } = await app("0.05");
    const form = new FormData();
    form.set("label", "hello");
    const multipart = await http.fetch(new Request("http://localhost/api/data", { method: "POST", body: form }));
    expect(multipart.status).toBe(200);
    expect(await multipart.json()).toEqual({ body: { label: "hello" } });

    const urlencoded = await http.fetch(
      new Request("http://localhost/form", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "name=Ada",
      }),
    );
    expect(urlencoded.status).toBe(200);
    expect(await urlencoded.json()).toEqual({ body: { name: "Ada" } });
  });
});

describe("resolveBodyTimeoutMs", () => {
  test("defaults to 60 seconds, takes seconds from the env, and 0 disables", () => {
    expect(DEFAULT_BODY_TIMEOUT_SECONDS).toBe(60);
    expect(resolveBodyTimeoutMs({})).toBe(60_000);
    expect(resolveBodyTimeoutMs(undefined)).toBe(60_000);
    expect(resolveBodyTimeoutMs({ SERVER_BODY_TIMEOUT: "120" })).toBe(120_000);
    expect(resolveBodyTimeoutMs({ SERVER_BODY_TIMEOUT: 45 })).toBe(45_000);
    expect(resolveBodyTimeoutMs({ SERVER_BODY_TIMEOUT: "0" })).toBe(0);
    expect(resolveBodyTimeoutMs({ SERVER_BODY_TIMEOUT: "nope" })).toBe(60_000);
    expect(resolveBodyTimeoutMs({ SERVER_BODY_TIMEOUT: "-5" })).toBe(60_000);
    expect(resolveBodyTimeoutMs({ SERVER_BODY_TIMEOUT: "" })).toBe(60_000);
  });
});

describe("readRequestBody", () => {
  test("returns every byte in order, and an empty array without a body", async () => {
    const chunks = ["ab", "cd", "ef"];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const request = new Request("http://localhost/", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(new TextDecoder().decode(await readRequestBody(request, 1000))).toBe("abcdef");
    expect((await readRequestBody(new Request("http://localhost/"), 1000)).byteLength).toBe(0);
  });
});
