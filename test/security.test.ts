import { describe, expect, it } from "vitest";
import {
  bytesToBase64Url,
  extractBearer,
  isValidBearer,
  isValidWebhookSecret,
  timingSafeEqual,
  verifyQstashSignature,
} from "../src/lib/security";

const encoder = new TextEncoder();

async function hmac(key: string, data: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data))));
}

async function sha256b64url(text: string): Promise<string> {
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

const b64 = (value: unknown): string => bytesToBase64Url(encoder.encode(JSON.stringify(value)));

async function makeJwt(key: string, claims: Record<string, unknown>, alg = "HS256"): Promise<string> {
  const head = b64({ alg, typ: "JWT" });
  const payload = b64(claims);
  return `${head}.${payload}.${await hmac(key, `${head}.${payload}`)}`;
}

describe("timingSafeEqual / bearer", () => {
  it("teng va teng bo'lmagan satrlar", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
    expect(timingSafeEqual("", "")).toBe(true);
  });

  it("Bearer sarlavhasini ajratadi", () => {
    expect(extractBearer("Bearer tok123")).toBe("tok123");
    expect(extractBearer("bearer   tok123  ")).toBe("tok123");
    expect(extractBearer("Basic abc")).toBeNull();
    expect(extractBearer(undefined)).toBeNull();
  });

  it("bo'sh secret bilan hech qachon ruxsat yo'q", () => {
    expect(isValidBearer("Bearer x", "")).toBe(false);
    expect(isValidBearer("Bearer x", undefined)).toBe(false);
    expect(isValidBearer("Bearer s3cret", "s3cret")).toBe(true);
    expect(isValidBearer("Bearer wrong", "s3cret")).toBe(false);
  });

  it("webhook secret", () => {
    expect(isValidWebhookSecret("abc", "abc")).toBe(true);
    expect(isValidWebhookSecret(undefined, "abc")).toBe(false);
    expect(isValidWebhookSecret("abc", "")).toBe(false);
  });
});

describe("verifyQstashSignature", () => {
  const key = "sig_current";
  const url = "https://w.example.dev/api/flush-album";
  const body = '{"sourceChatId":"-100","mediaGroupId":"g"}';
  const now = 1_700_000_000;

  async function claims(overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return { iss: "Upstash", sub: url, exp: now + 300, nbf: now - 1, body: await sha256b64url(body), ...overrides };
  }

  it("to'g'ri imzoni qabul qiladi (joriy yoki keyingi kalit)", async () => {
    const jwt = await makeJwt(key, await claims());
    expect(await verifyQstashSignature({ signature: jwt, signingKeys: [key], url, body, nowSeconds: now })).toBe(true);
    expect(
      await verifyQstashSignature({ signature: jwt, signingKeys: ["other", key], url, body, nowSeconds: now }),
    ).toBe(true);
  });

  it("noto'g'ri kalit, manzil, tana, muddat va alg ni rad etadi", async () => {
    const base = { signingKeys: [key], url, body, nowSeconds: now };
    expect(await verifyQstashSignature({ ...base, signature: await makeJwt("bad", await claims()) })).toBe(false);
    expect(
      await verifyQstashSignature({ ...base, signature: await makeJwt(key, await claims({ sub: "https://evil/x" })) }),
    ).toBe(false);
    expect(await verifyQstashSignature({ ...base, signature: await makeJwt(key, await claims()), body: "{}" })).toBe(
      false,
    );
    expect(
      await verifyQstashSignature({ ...base, signature: await makeJwt(key, await claims({ exp: now - 100 })) }),
    ).toBe(false);
    expect(
      await verifyQstashSignature({ ...base, signature: await makeJwt(key, await claims({ iss: "x" })) }),
    ).toBe(false);
    expect(await verifyQstashSignature({ ...base, signature: await makeJwt(key, await claims(), "none") })).toBe(false);
    expect(await verifyQstashSignature({ ...base, signature: "a.b" })).toBe(false);
    expect(await verifyQstashSignature({ ...base, signature: undefined })).toBe(false);
    expect(
      await verifyQstashSignature({ ...base, signingKeys: [undefined, ""], signature: await makeJwt(key, await claims()) }),
    ).toBe(false);
  });
});
