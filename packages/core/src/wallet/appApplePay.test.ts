import { beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted(() => ({ cdp: { onrampSandbox: false } }));
const createOrder = vi.hoisted(() => vi.fn());
const getWallet = vi.hoisted(() => vi.fn());
const getUserData = vi.hoisted(() => vi.fn());
const getOrder = vi.hoisted(() => vi.fn());

vi.mock("@/config/config.js", () => ({ config: cfg }));
vi.mock("@/utils/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/discovery/adapters/wallet.adapter.js", () => ({
  WalletAdapter: { getEmbeddedWallet: getWallet },
}));
vi.mock("@/wallet/onrampUserData.js", () => ({ OnrampUserDataAdapter: { get: getUserData } }));
vi.mock("@/wallet/onrampLimits.js", () => ({
  headlessBlockedReasonFromError: (err: unknown) =>
    String(err).includes("guest_transaction_count") ? "guest_transaction_count" : undefined,
}));
vi.mock("@/wallet/onramp.js", () => ({
  APPLE_PAY_METHOD: "GUEST_CHECKOUT_APPLE_PAY",
  createHeadlessOnrampOrder: createOrder,
  getOnrampOrder: getOrder,
  isCoinbaseRegionForbiddenError: (err: unknown) => String(err).includes("guest_region_forbidden"),
}));

import { getAppApplePayOrder, phoneVerifiedAt, startAppApplePay } from "@/wallet/appApplePay.js";

const PHONE = "+14155550123";
const WALLET = "0x1111111111111111111111111111111111111111";

describe("startAppApplePay", () => {
  beforeEach(() => {
    cfg.cdp.onrampSandbox = false;
    createOrder.mockReset();
    getWallet.mockResolvedValue({ address: WALLET });
    getUserData.mockResolvedValue({
      email: "a@b.co",
      emailVerifiedAt: new Date(),
      phoneVerifiedAt: new Date(),
    });
  });

  it("creates an Apple Pay order with no domain (iOS WebView) and returns the link", async () => {
    createOrder.mockResolvedValue({
      order: { orderId: "o1" },
      paymentLink: { url: "https://pay.coinbase.com/x?a=1", paymentLinkType: "PAYMENT_LINK_TYPE_APPLE_PAY_BUTTON" },
    });
    const r = await startAppApplePay({ phone: PHONE, amountUsd: 50, clientIp: "1.2.3.4" });
    expect(r).toEqual({ url: "https://pay.coinbase.com/x?a=1", orderId: "o1" });
    const body = createOrder.mock.calls[0]![0];
    expect(body).not.toHaveProperty("domain");
    expect(body).toMatchObject({
      address: WALLET,
      email: "a@b.co",
      phoneNumber: PHONE,
      paymentAmount: "50.00",
      paymentMethod: "GUEST_CHECKOUT_APPLE_PAY",
      purchaseCurrency: "USDC",
      destinationNetwork: "base",
      clientIp: "1.2.3.4",
    });
  });

  it("marks sandbox orders and links", async () => {
    cfg.cdp.onrampSandbox = true;
    createOrder.mockResolvedValue({ order: { orderId: "o2" }, paymentLink: { url: "https://pay.coinbase.com/x" } });
    const r = await startAppApplePay({ phone: PHONE, amountUsd: 10 });
    expect(r.url).toContain("useApplePaySandbox=true");
    expect(createOrder.mock.calls[0]![0].partnerUserRef).toMatch(/^sandbox-/);
  });

  it("is US-only", async () => {
    await expect(startAppApplePay({ phone: "+447700900123", amountUsd: 20 })).rejects.toMatchObject({
      code: "us_only",
    });
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("asks for an email, then for its code", async () => {
    getUserData.mockResolvedValueOnce(null);
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 20 })).rejects.toMatchObject({
      code: "need_email",
      status: 409,
    });
    getUserData.mockResolvedValueOnce({ email: "a@b.co", emailVerifiedAt: null });
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 20 })).rejects.toMatchObject({
      code: "need_email_code",
    });
  });

  it("rejects amounts under Coinbase's Apple Pay minimum", async () => {
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 2 })).rejects.toMatchObject({ code: "bad_amount" });
  });

  it("maps Coinbase limit and region errors", async () => {
    createOrder.mockRejectedValueOnce(new Error("429 guest_transaction_count"));
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 20 })).rejects.toMatchObject({ code: "limit" });
    createOrder.mockRejectedValueOnce(new Error("403 guest_region_forbidden"));
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 20 })).rejects.toMatchObject({ code: "us_only" });
  });
});

describe("phone verification", () => {
  beforeEach(() => {
    cfg.cdp.onrampSandbox = false;
    createOrder.mockReset();
    getWallet.mockResolvedValue({ address: WALLET });
  });

  it("asks for a fresh SMS code when the stamp is missing or stale", async () => {
    getUserData.mockResolvedValueOnce({ email: "a@b.co", emailVerifiedAt: new Date(), phoneVerifiedAt: null });
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 20 })).rejects.toMatchObject({
      code: "need_phone_code",
      status: 409,
    });
    getUserData.mockResolvedValueOnce({
      email: "a@b.co",
      emailVerifiedAt: new Date(),
      phoneVerifiedAt: new Date(Date.now() - 58 * 24 * 60 * 60 * 1000),
    });
    await expect(startAppApplePay({ phone: PHONE, amountUsd: 20 })).rejects.toMatchObject({
      code: "need_phone_code",
    });
    expect(createOrder).not.toHaveBeenCalled();
  });

  it("sends the real stamp to Coinbase", async () => {
    const stamped = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    getUserData.mockResolvedValueOnce({ email: "a@b.co", emailVerifiedAt: new Date(), phoneVerifiedAt: stamped });
    createOrder.mockResolvedValue({ order: { orderId: "o3" }, paymentLink: { url: "https://pay.coinbase.com/x" } });
    await startAppApplePay({ phone: PHONE, amountUsd: 20 });
    expect(createOrder.mock.calls[0]![0].phoneNumberVerifiedAt).toBe(stamped.toISOString());
  });
});

describe("phoneVerifiedAt", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  it("uses the stamped sign-in when recent", () => {
    const d = new Date("2026-11-20T12:00:00Z");
    expect(phoneVerifiedAt(d, now)).toBe(d);
  });
  it("never guesses: no stamp, or one 55+ days old, is null", () => {
    expect(phoneVerifiedAt(null, now)).toBeNull();
    expect(phoneVerifiedAt(new Date("2026-10-01T12:00:00Z"), now)).toBeNull();
  });
});

describe("getAppApplePayOrder", () => {
  const ID = "11111111-2222-3333-4444-555555555555";
  beforeEach(() => {
    getWallet.mockResolvedValue({ address: WALLET });
    getOrder.mockReset();
  });

  it("maps Coinbase statuses", async () => {
    getOrder.mockResolvedValueOnce({ destinationAddress: WALLET.toUpperCase().replace("0X", "0x"), status: "ONRAMP_ORDER_STATUS_COMPLETED", txHash: "0xabc" });
    expect(await getAppApplePayOrder({ phone: PHONE, orderId: ID })).toEqual({ status: "completed", txHash: "0xabc" });
    getOrder.mockResolvedValueOnce({ destinationAddress: WALLET, status: "ONRAMP_ORDER_STATUS_FAILED" });
    expect(await getAppApplePayOrder({ phone: PHONE, orderId: ID })).toEqual({ status: "failed", txHash: null });
    getOrder.mockResolvedValueOnce({ destinationAddress: WALLET, status: "ONRAMP_ORDER_STATUS_PENDING_PAYMENT" });
    expect((await getAppApplePayOrder({ phone: PHONE, orderId: ID }))?.status).toBe("pending");
  });

  it("hides orders that pay into someone else's wallet", async () => {
    getOrder.mockResolvedValueOnce({ destinationAddress: "0x2222222222222222222222222222222222222222", status: "ONRAMP_ORDER_STATUS_COMPLETED" });
    expect(await getAppApplePayOrder({ phone: PHONE, orderId: ID })).toBeNull();
  });
});
