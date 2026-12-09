import type { Server } from "node:http";

import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ giftForCode: vi.fn(), cardFor: vi.fn() }));

vi.mock("@/people/wrenClaim.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/people/wrenClaim.js")>()),
  giftForCode: mocks.giftForCode,
  cardFor: mocks.cardFor,
  wrenPublicOrigin: () => "https://wren.test",
}));
vi.mock("@/utils/logger.js", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import { mountWrenApi } from "@/api/wren.router.js";
import { stockCardColors } from "@/people/wrenClaim.js";

const card = {
  giftId: "g1",
  from: "Mateo",
  amount: "$50",
  stockName: "Apple",
  ticker: "AAPL",
  colors: stockCardColors("AAPLc"),
  state: "waiting" as const,
  holdHours: 72,
};

describe("claim link routes", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const app = express();
    mountWrenApi(app);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    delete process.env.WREN_APP_STORE_ID;
    process.env.WREN_DOWNLOAD_URL = "https://testflight.apple.com/join/x";
    mocks.giftForCode.mockImplementation(async (code: string) => (code === "abc123" ? { id: "g1" } : null));
    mocks.cardFor.mockResolvedValue(card);
  });

  it("serves the page with the unfurl tags and a state-keyed image", async () => {
    const res = await fetch(`${base}/c/abc123`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const html = await res.text();
    expect(html).toContain('property="og:title" content="Mateo sent you $50 of Apple"');
    expect(html).toContain('property="og:description" content="Get Wren to claim it and start sending."');
    expect(html).toContain('property="og:image" content="https://wren.test/c/abc123/card-waiting.png"');
    expect(html).toContain('property="og:image:secure_url" content="https://wren.test/c/abc123/card-waiting.png"');
    expect(html).toContain('property="og:image:type" content="image/png"');
    expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="https://wren.test/apple-touch-icon.png"');
    expect(html).not.toContain("apple-itunes-app");
    expect(html).not.toContain("?v=");
  });

  it("adds the App Store banner only when the app id is set", async () => {
    process.env.WREN_APP_STORE_ID = "123456789";
    const html = await (await fetch(`${base}/c/abc123`)).text();
    expect(html).toContain('<meta name="apple-itunes-app" content="app-id=123456789, app-argument=wren://g/g1">');
  });

  it("answers HEAD on the page", async () => {
    const res = await fetch(`${base}/c/abc123`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("serves the card image immutable, with its length, under 300 KB", async () => {
    const res = await fetch(`${base}/c/abc123/card-waiting.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const body = Buffer.from(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(body.length);
    expect(body.subarray(1, 4).toString()).toBe("PNG");
    expect(body.readUInt32BE(16)).toBe(1200);
    expect(body.readUInt32BE(20)).toBe(630);
    expect(body.length).toBeLessThan(300_000);
  }, 20_000);

  it("answers HEAD on the card with the same headers and no body", async () => {
    const res = await fetch(`${base}/c/abc123/card-claimed.png`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Number(res.headers.get("content-length"))).toBeGreaterThan(1000);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  }, 20_000);

  it("404s unknown codes and states", async () => {
    expect((await fetch(`${base}/c/nope99`)).status).toBe(404);
    expect((await fetch(`${base}/c/abc123/card-bogus.png`)).status).toBe(404);
  });

  it("serves the 180px touch icon", async () => {
    const res = await fetch(`${base}/apple-touch-icon.png`);
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.readUInt32BE(16)).toBe(180);
    expect(Number(res.headers.get("content-length"))).toBe(body.length);
  });
});
