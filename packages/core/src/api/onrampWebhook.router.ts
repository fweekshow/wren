import { Router, type Request, type Response } from "express";
import express from "express";

import { config } from "@/config/config.js";
import { WalletAdapter } from "@/discovery/adapters/wallet.adapter.js";
import { logger } from "@/utils/logger.js";
import { verifyCdpWebhookSignature } from "@/wallet/cdpWebhookSignature.js";
import { OnrampWebhookOrdersAdapter } from "@/wallet/onrampWebhookOrders.js";
import { recordOnrampFunding } from "@/wallet/recordOnrampFunding.js";
import { startStockGiftAfterFunding, StockGiftAdapter } from "@/wallet/stockGift.js";

const router = Router();
// Raw bytes: the signature covers the body exactly as Coinbase sent it. This
// router is mounted before the app-wide express.json() for the same reason.
const raw = express.raw({ type: "*/*", limit: "256kb" });

interface OnrampWebhookPayload {
  eventType?: string;
  status?: string;
  destinationAddress?: string;
  walletAddress?: string;
  partnerUserRef?: string;
  paymentTotal?: string;
  paymentSubtotal?: string;
  orderId?: string;
  id?: string;
}

/**
 * Coinbase Onramp transaction webhooks — source of truth when the user closes
 * /pay before postMessage polling_success fires. Register in CDP portal.
 *
 * Returns 200 quickly; stock-gift fulfillment is fire-and-forget (never await
 * the swap inside the webhook). Never buys from recordOnrampFunding alone.
 */
router.post("/api/webhooks/coinbase-onramp", raw, async (req: Request, res: Response) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  const secret = config.cdp.onrampWebhookSecret;
  if (secret) {
    const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
    const ok = verifyCdpWebhookSignature({
      secret,
      signatureHeader: one(req.headers["x-webhook-signature"] ?? req.headers["x-hook0-signature"]),
      rawBody,
      header: (name) => one(req.headers[name]),
    });
    if (!ok) {
      res.status(401).json({ error: "Invalid webhook signature" });
      return;
    }
  }

  let payload: OnrampWebhookPayload;
  try {
    const parsed = JSON.parse(rawBody) as OnrampWebhookPayload & { data?: OnrampWebhookPayload };
    // Accept a bare event or one wrapped in { data }.
    payload = parsed.data && !parsed.eventType ? { ...parsed.data, eventType: parsed.data.eventType ?? (parsed as { type?: string }).type } : parsed;
  } catch {
    res.status(400).json({ error: "Bad JSON" });
    return;
  }
  const eventType = payload.eventType ?? "";
  const status = String(payload.status ?? "");
  const isSuccess =
    eventType === "onramp.transaction.success" ||
    (eventType === "onramp.transaction.updated" && status.includes("COMPLETED"));

  if (!isSuccess) {
    // PROCESSING means the person paid and USDC is on its way; FAILED needs no
    // credit. The app follows its own order through GET /api/app/apple-pay/:id.
    logger.info({ eventType, status, orderId: payload.orderId }, "[onramp-webhook] event");
    res.json({ ok: true, ignored: true });
    return;
  }

  try {
    const destination = (payload.destinationAddress ?? payload.walletAddress ?? "").toLowerCase();
    let senderId: string | null = null;

    if (destination) {
      senderId = await WalletAdapter.findByEmbeddedAddress(destination);
    }

    if (!senderId && payload.partnerUserRef) {
      const ref = payload.partnerUserRef;
      if (ref.startsWith("im-") || ref.startsWith("sandbox-")) {
        logger.warn({ partnerUserRef: ref }, "[onramp-webhook] no wallet match for partnerUserRef");
      } else {
        senderId = await WalletAdapter.findByEmbeddedAddress(ref);
      }
    }

    if (!senderId) {
      logger.warn({ payload }, "[onramp-webhook] could not resolve sender for onramp success");
      res.json({ ok: true, unmatched: true });
      return;
    }

    const amountRaw = Number(payload.paymentSubtotal ?? payload.paymentTotal);
    const amountUsd = Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : undefined;
    const orderId =
      typeof payload.orderId === "string"
        ? payload.orderId
        : typeof payload.id === "string"
          ? payload.id
          : null;

    if (orderId && !(await OnrampWebhookOrdersAdapter.claimCompleted(orderId, senderId))) {
      res.json({ ok: true, duplicate: true });
      return;
    }

    const openGift = destination
      ? await StockGiftAdapter.findOpenByWallet(destination)
      : null;
    await recordOnrampFunding({ senderId, amountUsd, skipDm: Boolean(openGift) });

    if (destination) {
      await startStockGiftAfterFunding({
        walletAddress: destination,
        coinbaseOrderId: orderId,
      });
    }

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, payload }, "[onramp-webhook] handler failed");
    res.status(500).json({ error: "Webhook handler failed" });
  }
});

export function mountOnrampWebhookApi(app: import("express").Express): void {
  app.use(router);
}
