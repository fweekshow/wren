import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

import { verifyCdpWebhookSignature } from "@/wallet/cdpWebhookSignature.js";

const SECRET = "whsec_test";
const BODY = JSON.stringify({ eventType: "onramp.transaction.updated", orderId: "o1" });
const NOW = 1_800_000_000;
const mac = (s: string) => crypto.createHmac("sha256", SECRET).update(s, "utf8").digest("hex");
const headers: Record<string, string> = {
  "content-type": "application/json",
  "x-event-id": "ev1",
  "x-event-type": "onramp.transaction.updated",
};
const check = (signatureHeader: string | undefined, rawBody = BODY, nowS = NOW) =>
  verifyCdpWebhookSignature({ secret: SECRET, signatureHeader, rawBody, header: (n) => headers[n], nowS });

describe("verifyCdpWebhookSignature", () => {
  it("accepts a good v0", () => {
    expect(check(`t=${NOW},v0=${mac(`${NOW}.${BODY}`)}`)).toBe(true);
  });

  it("accepts a good v1 bound to headers", () => {
    const h = "content-type x-event-id x-event-type";
    const v1 = mac(`${NOW}.${h}.application/json.ev1.onramp.transaction.updated.${BODY}`);
    expect(check(`t=${NOW},v0=deadbeef,h=${h},v1=${v1}`)).toBe(true);
  });

  it("rejects a missing, wrong, or tampered signature", () => {
    expect(check(undefined)).toBe(false);
    expect(check(`t=${NOW},v0=${"0".repeat(64)}`)).toBe(false);
    expect(check(`t=${NOW},v0=${mac(`${NOW}.${BODY}`)}`, BODY.replace("o1", "o2"))).toBe(false);
    expect(check(`t=${NOW},v0=not-hex`)).toBe(false);
  });

  it("rejects replays and future timestamps", () => {
    const old = NOW - 301;
    expect(check(`t=${old},v0=${mac(`${old}.${BODY}`)}`)).toBe(false);
    const future = NOW + 120;
    expect(check(`t=${future},v0=${mac(`${future}.${BODY}`)}`)).toBe(false);
  });
});
