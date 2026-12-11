import { describe, expect, test } from "bun:test";
import { FakeClock, FakeHttp, minutes } from "@tamarak/laravel-ts-core";
import {
  FakeStorage,
  MemoryStorageDisk,
  RuntimeStorageManager,
  S3FetchStorageDisk,
  createAwsS3Client,
  signAwsV4Request,
  verifyStorageTemporaryUrl,
} from "../src";

describe("StorageManager, FakeStorage & Signed Temporary URLs", () => {
  test("reads, writes, lists, deletes, and expires temporaryUrl cleanly via Clock", async () => {
    const clock = new FakeClock(new Date("2026-12-07T12:00:00.000Z"));
    const appKey = "storage-test-app-key-minimum-32bytes";

    const manager = new RuntimeStorageManager("local");
    manager.register("local", new MemoryStorageDisk("local", appKey, clock));
    manager.register("s3", new MemoryStorageDisk("s3", appKey, clock));

    await manager.put("/uploads/hello.txt", "world");
    expect(await manager.exists("uploads/hello.txt")).toBe(true);
    expect(await manager.getText("uploads/hello.txt")).toBe("world");
    expect(await manager.list("uploads/")).toEqual(["uploads/hello.txt"]);

    const url = await manager.disk("s3").temporaryUrl("reports/q4.pdf", minutes(10));
    expect(await verifyStorageTemporaryUrl(appKey, clock, url)).toBe(true);
    expect(await verifyStorageTemporaryUrl(appKey, clock, `${url}&tamper=1`)).toBe(false);

    clock.travel(minutes(11));
    expect(await verifyStorageTemporaryUrl(appKey, clock, url)).toBe(false);

    expect(await manager.delete("uploads/hello.txt")).toBe(true);
    expect(await manager.exists("uploads/hello.txt")).toBe(false);

    const fake = new FakeStorage(appKey, clock);
    fake.assertEmpty();
    await fake.put("avatars/1.png", new Uint8Array([1, 2, 3]));
    fake.assertExists("avatars/1.png");
    fake.assertMissing("avatars/2.png");
    fake.assertCount(1);
    expect(await fake.stat("avatars/1.png")).toEqual({ size: 3, contentType: undefined });
    // deleteDirectory on a regular file path leaves it untouched
    expect(await fake.deleteDirectory("avatars/1.png")).toBe(false);
    fake.assertExists("avatars/1.png");
    expect(await fake.deleteDirectory("avatars")).toBe(true);
    fake.assertEmpty();
  });

  test("AWS SigV4 signer produces valid Authorization & X-Amz-Date headers for S3FetchStorageDisk", async () => {
    const clock = new FakeClock(new Date("2026-12-08T10:00:00.000Z"));
    const headers = await signAwsV4Request({
      method: "PUT",
      url: "https://s3.us-east-1.amazonaws.com/my-bucket/docs/readme.txt",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      now: clock.now(),
      body: "hello s3",
    });

    expect(headers["x-amz-date"]).toBe("20261208T100000Z");
    expect(headers.authorization).toStartWith(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261208/us-east-1/s3/aws4_request, SignedHeaders=",
    );

    const httpFake = new FakeHttp(clock);
    httpFake.stub("https://s3.us-east-1.amazonaws.com/*", (req) => {
      if (req.method === "GET" && req.url.includes("list-type=2")) {
        return { status: 200, body: "<ListBucketResult><Contents><Key>hello.txt</Key></Contents></ListBucketResult>" };
      }
      return { status: 200, body: "remote-content" };
    });

    const s3Client = createAwsS3Client({
      endpoint: "https://s3.us-east-1.amazonaws.com",
      bucket: "my-bucket",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      clock,
      http: httpFake.asClient(),
    });
    const disk = new S3FetchStorageDisk("s3", s3Client, "app-key-32-chars", clock);
    await disk.put("hello.txt", "hello s3");
    expect(await disk.list()).toEqual(["hello.txt"]);
    httpFake.assertSent((r) => Boolean(r.headers.authorization?.startsWith("AWS4-HMAC-SHA256")));
  });
});
