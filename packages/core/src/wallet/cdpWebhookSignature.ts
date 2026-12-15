/**
 * Checks a CDP webhook's X-Webhook-Signature (X-Hook0-Signature is the older
 * name, same value). Format: `t=<unix s>,v0=<hex>,h=<header names>,v1=<hex>`.
 *
 * - v0 = HMAC-SHA256(secret, `${t}.${rawBody}`)
 * - v1 = HMAC-SHA256(secret, `${t}.${h}.${values of h joined by "."}.${rawBody}`)
 *
 * Either one matching is enough. The secret is the subscription's
 * metadata.secret. Coinbase suggests a 5-minute replay window.
 */
import crypto from "node:crypto";

export const CDP_WEBHOOK_MAX_AGE_S = 5 * 60;

export type HeaderLookup = (name: string) => string | undefined;

function hmac(secret: string, payload: string): string {
  return crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

function sameHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export function parseCdpSignature(header: string): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const piece of header.split(",")) {
    const i = piece.indexOf("=");
    if (i > 0) parts[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  return parts;
}

export function verifyCdpWebhookSignature(input: {
  secret: string;
  signatureHeader: string | undefined;
  rawBody: string;
  header: HeaderLookup;
  nowS?: number;
  maxAgeS?: number;
}): boolean {
  if (!input.signatureHeader) return false;
  const sig = parseCdpSignature(input.signatureHeader);
  const t = Number(sig.t);
  if (!sig.t || !Number.isInteger(t)) return false;
  const now = input.nowS ?? Math.floor(Date.now() / 1000);
  const maxAge = input.maxAgeS ?? CDP_WEBHOOK_MAX_AGE_S;
  // Too old is a replay; far in the future is a forged or broken clock.
  if (now - t > maxAge || t - now > 60) return false;

  if (sig.v0 && sameHex(sig.v0, hmac(input.secret, `${sig.t}.${input.rawBody}`))) return true;

  if (sig.v1 && sig.h !== undefined) {
    const names = sig.h.split(" ").filter(Boolean);
    const values = names.map((n) => input.header(n.toLowerCase()) ?? "").join(".");
    const expected = hmac(input.secret, `${sig.t}.${sig.h}.${values}.${input.rawBody}`);
    if (sameHex(sig.v1, expected)) return true;
  }
  return false;
}
