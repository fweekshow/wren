import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted(() => ({ cdp: { onrampWebhookSecret: "whsec_test" } }));
const findByAddress = vi.hoisted(() => vi.fn());
const claim = vi.hoisted(() => vi.fn());
const record = vi.hoisted(() => vi.fn());
const startGift = vi.hoisted(() => vi.fn());

vi.mock("@/config/config.js", () => ({ config: cfg }));
vi.mock("@/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/discovery/adapters/wallet.adapter.js", () => ({
  WalletAdapter: { findByEmbeddedAddress: findByAddress },
}));
vi.mock("@/wallet/onrampWebhookOrders.js", () => ({ OnrampWebhookOrdersAdapter: { claimCompleted: claim } }));
vi.mock("@/wallet/recordOnrampFunding.js", () => ({ recordOnrampFunding: record }));
vi.mock("@/wallet/stockGift.js", () => ({
  startStockGiftAfterFunding: startGift,
  StockGiftAdapter: { findOpenByWallet: vi.fn().mockResolvedValue(null) },
}));

import { mountOnrampWebhookApi } from "@/api/onrampWebhook.router.js";

const WALLET = "0x1111111111111111111111111111111111111111";
let base = "";
let server: ReturnType<express.Express["listen"]>;

beforeAll(async () => {
  const app = express();
  mountOnrampWebhookApi(app);
  app.use(express.json());
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  findByAddress.mockReset().mockResolvedValue("+14155550123");
  claim.mockReset().mockResolvedValue(true);
  record.mockReset().mockResolvedValue(undefined);
  startGift.mockReset().mockResolvedValue(undefined);
});

function post(body: object, sign = true) {
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const v0 = crypto.createHmac("sha256", "whsec_test").update(`${t}.${raw}`).digest("hex");
  return fetch(`${base}/api/webhooks/coinbase-onramp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(sign ? { "x-webhook-signature": `t=${t},v0=${v0}` } : {}) },
    body: raw,
  });
}

const completed = {
  eventType: "onramp.transaction.updated",
  status: "ONRAMP_ORDER_STATUS_COMPLETED",
  orderId: "11111111-2222-3333-4444-555555555555",
  destinationAddress: WALLET,
  paymentSubtotal: "48.80",
};

describe("coinbase onramp webhook", () => {
  it("rejects unsigned deliveries", async () => {
    const r = await post(completed, false);
    expect(r.status).toBe(401);
    expect(record).not.toHaveBeenCalled();
  });

  it("credits a completed order once", async () => {
    const r = await post(completed);
    expect(r.status).toBe(200);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ senderId: "+14155550123", amountUsd: 48.8 }));
    expect(startGift).toHaveBeenCalledWith({ walletAddress: WALLET, coinbaseOrderId: completed.orderId });

    claim.mockResolvedValueOnce(false);
    const again = await post({ ...completed, eventType: "onramp.transaction.success" });
    expect(await again.json()).toMatchObject({ duplicate: true });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("acknowledges PROCESSING without crediting", async () => {
    const r = await post({ ...completed, status: "ONRAMP_ORDER_STATUS_PROCESSING" });
    expect(await r.json()).toMatchObject({ ignored: true });
    expect(record).not.toHaveBeenCalled();
  });
});
