const encoder = new TextEncoder();

/** Uzunlikdan qat'i nazar doimiy vaqtli taqqoslash (timing attack ga qarshi). */
export function timingSafeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function extractBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

/** Bo'sh secret bilan hech qachon ruxsat bermaydi. */
export function isValidBearer(header: string | null | undefined, secret: string | undefined): boolean {
  if (!secret) return false;
  const token = extractBearer(header);
  if (!token) return false;
  return timingSafeEqual(token, secret);
}

export function isValidWebhookSecret(header: string | null | undefined, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  return timingSafeEqual(header, secret);
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface QstashClaims {
  iss?: unknown;
  sub?: unknown;
  exp?: unknown;
  nbf?: unknown;
  body?: unknown;
}

export interface QstashVerifyInput {
  signature: string | null | undefined;
  signingKeys: Array<string | undefined>;
  /** QStash ga publish qilingan aniq manzil. */
  url: string;
  body: string;
  nowSeconds?: number;
}

async function verifyWithKey(signingInput: string, signature: Uint8Array, key: string): Promise<boolean> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", cryptoKey, signature, encoder.encode(signingInput));
}

/**
 * Upstash QStash `Upstash-Signature` JWT (HS256) ni tekshiradi:
 * imzo, `iss`, `sub` (manzil), `exp`/`nbf` va tana SHA-256 xeshi.
 */
export async function verifyQstashSignature(input: QstashVerifyInput): Promise<boolean> {
  const { signature, url, body } = input;
  const keys = input.signingKeys.filter((k): k is string => typeof k === "string" && k.length > 0);
  if (!signature || keys.length === 0) return false;

  const parts = signature.split(".");
  if (parts.length !== 3) return false;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  let header: { alg?: unknown };
  let claims: QstashClaims;
  let signatureBytes: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerPart))) as { alg?: unknown };
    claims = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadPart))) as QstashClaims;
    signatureBytes = base64UrlToBytes(signaturePart);
  } catch {
    return false;
  }
  if (header.alg !== "HS256") return false;

  let signatureOk = false;
  for (const key of keys) {
    if (await verifyWithKey(`${headerPart}.${payloadPart}`, signatureBytes, key)) {
      signatureOk = true;
      break;
    }
  }
  if (!signatureOk) return false;

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = 10;
  if (claims.iss !== "Upstash") return false;
  if (claims.sub !== url) return false;
  if (typeof claims.exp !== "number" || claims.exp + skew < now) return false;
  if (typeof claims.nbf === "number" && claims.nbf - skew > now) return false;
  if (typeof claims.body !== "string") return false;

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
  return timingSafeEqual(claims.body.replace(/=+$/, ""), bytesToBase64Url(digest));
}
