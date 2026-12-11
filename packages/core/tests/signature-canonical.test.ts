import { describe, expect, test } from "bun:test";
import { FakeClock, createSignedUrl, fromBase64Url, hmacSign, hmacVerify, seconds, verifySignedUrl } from "../src";

const KEY = "base64:signature-canonical-test-key";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A different last character that decodes to the same bytes: the same top four bits, other unused bits. */
function sameBytesSibling(signature: string): string {
  const last = ALPHABET.indexOf(signature.at(-1)!);
  const sibling = ALPHABET[(last & ~0b11) | (((last & 0b11) + 1) & 0b11)]!;
  return signature.slice(0, -1) + sibling;
}

describe("HMAC signatures are accepted in one encoding only", () => {
  test("the premise: a 43-character signature has two unused bits that a decoder ignores", async () => {
    const signature = await hmacSign(KEY, "payload", "signed-url");
    expect(signature).toHaveLength(43);
    const tampered = sameBytesSibling(signature);
    expect(tampered).not.toBe(signature);
    expect([...fromBase64Url(tampered)]).toEqual([...fromBase64Url(signature)]);
  });

  test("hmacVerify rejects a last character that only differs in the unused bits", async () => {
    for (const payload of ["a", "b", "/posts/1?x=1", "c", "d", "e"]) {
      const signature = await hmacSign(KEY, payload, "signed-url");
      expect(await hmacVerify(KEY, payload, signature, "signed-url")).toBe(true);
      const last = ALPHABET.indexOf(signature.at(-1)!);
      for (let bits = 0; bits < 4; bits++) {
        const variant = signature.slice(0, -1) + ALPHABET[(last & ~0b11) | bits]!;
        expect(await hmacVerify(KEY, payload, variant, "signed-url")).toBe(variant === signature);
      }
    }
  });

  test("hmacVerify rejects the standard alphabet, padding, whitespace and wrong lengths", async () => {
    let checked = 0;
    for (let i = 0; i < 200 && checked < 5; i++) {
      const payload = `payload-${i}`;
      const signature = await hmacSign(KEY, payload, "signed-url");
      if (!/[-_]/.test(signature)) continue;
      checked++;
      expect(await hmacVerify(KEY, payload, signature.replaceAll("-", "+").replaceAll("_", "/"), "signed-url")).toBe(false);
    }
    expect(checked).toBeGreaterThan(0);
    const signature = await hmacSign(KEY, "p", "signed-url");
    expect(await hmacVerify(KEY, "p", `${signature}=`, "signed-url")).toBe(false);
    expect(await hmacVerify(KEY, "p", ` ${signature}`, "signed-url")).toBe(false);
    expect(await hmacVerify(KEY, "p", `${signature.slice(0, 20)}\n${signature.slice(20)}`, "signed-url")).toBe(false);
    expect(await hmacVerify(KEY, "p", signature.slice(0, -1), "signed-url")).toBe(false);
    expect(await hmacVerify(KEY, "p", "", "signed-url")).toBe(false);
    expect(await hmacVerify(KEY, "p", "é".repeat(43), "signed-url")).toBe(false);
    expect(await hmacVerify(KEY, "p", signature, "signed-url")).toBe(true);
  });

  test("verifySignedUrl rejects a tampered final character and accepts the original", async () => {
    const clock = new FakeClock(new Date("2026-12-10T00:00:00Z"));
    const signed = await createSignedUrl(KEY, clock, "/invoices/7?tab=lines", { expiresIn: seconds(300) });
    expect(await verifySignedUrl(KEY, clock, signed)).toBe(true);

    const signature = new URL(signed, "http://localhost").searchParams.get("signature")!;
    expect(signed.endsWith(signature)).toBe(true);
    const tampered = signed.slice(0, -1) + sameBytesSibling(signature).at(-1);
    expect(tampered).not.toBe(signed);
    expect(await verifySignedUrl(KEY, clock, tampered)).toBe(false);
  });
});
