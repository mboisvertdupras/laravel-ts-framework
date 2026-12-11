import { describe, expect, test } from "bun:test";
import { defineJob, seconds } from "@tamarak/laravel-ts-core";
import { CloudflareQueueDriver, type CloudflareQueueEnvelope } from "../src";

describe("CloudflareQueueDriver delays round up", () => {
  test("dispatch and chain send delaySeconds rounded up, so a job never runs early", async () => {
    const sent: Array<{ body: CloudflareQueueEnvelope; delaySeconds: number | undefined }> = [];
    const binding = {
      async send(body: CloudflareQueueEnvelope, options?: { delaySeconds?: number }) {
        sent.push({ body, delaySeconds: options?.delaySeconds });
      },
    };
    const driver = new CloudflareQueueDriver(binding as never);
    const Job = defineJob<{ n: number }>({ name: "Job", handle() {} });

    await driver.dispatch(Job, { n: 1 }, { delay: { milliseconds: 800 } as any });
    await driver.dispatch(Job, { n: 2 }, { delay: { milliseconds: 1_500 } as any });
    await driver.dispatch(Job, { n: 3 }, { delay: seconds(30) });
    await driver.dispatch(Job, { n: 4 });
    await driver.chain([{ job: Job, payload: { n: 5 } }, { job: Job, payload: { n: 6 } }], { delay: { milliseconds: 1_001 } as any });

    expect(sent.map((s) => s.delaySeconds)).toEqual([1, 2, 30, undefined, 2]);
  });
});
