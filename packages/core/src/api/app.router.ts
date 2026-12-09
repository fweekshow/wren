import express, { Router, type Request, type Response } from "express";
import { CdpClient } from "@coinbase/cdp-sdk";

import { config } from "@/config/config.js";
import { verifyPortfolioAccessToken } from "@/portfolio/access.js";
import { WalletAdapter } from "@/discovery/adapters/wallet.adapter.js";
import { ContactsAdapter } from "@/messaging/contacts.adapter.js";
import { buildPortfolioForAppDashboard } from "@/portfolio/service.js";
import { invalidatePortfolioSnapshot } from "@/portfolio/snapshot.js";
import { recordOnrampFunding } from "@/wallet/recordOnrampFunding.js";
import { listPublicStocks } from "@/api/webGift.service.js";
import { logger } from "@/utils/logger.js";
import { onlyPriceable, priceableSymbols } from "@/discovery/stocks/priceHistory.js";
import { sortByVolume, stockVolumes24h } from "@/discovery/stocks/stockVolume.js";

const router = Router();
const json = express.json({ limit: "256kb" });

let cdpClient: CdpClient | null = null;
function cdp(): CdpClient {
  if (!cdpClient) {
    cdpClient = new CdpClient({
      apiKeyId: config.cdp.apiKeyId,
      apiKeySecret: config.cdp.apiKeySecret,
      walletSecret: config.cdp.walletSecret,
    });
  }
  return cdpClient;
}

function sessionCredentials(req: Request): { user: string; token: string } {
  return {
    user:
      (typeof req.query.user === "string" && req.query.user) ||
      (typeof req.body?.user === "string" && req.body.user) ||
      "",
    token:
      (typeof req.query.token === "string" && req.query.token) ||
      (typeof req.body?.token === "string" && req.body.token) ||
      "",
  };
}

/** Verify ?user + ?token (or body) and return the senderId, or null (and 401s). */
function authed(req: Request, res: Response): string | null {
  const { user, token } = sessionCredentials(req);
  if (!user || !token) {
    res.status(400).json({ error: "Missing user or token" });
    return null;
  }
  const verified = verifyPortfolioAccessToken(user, token);
  if (!verified.ok) {
    res.status(401).json({ error: "Invalid session", reason: verified.reason });
    return null;
  }
  return user;
}

// ── Portfolio: the signed-in dashboard shows the Basemate embedded wallet only ─
router.get("/api/app/portfolio", async (req: Request, res: Response) => {
  const user = authed(req, res);
  if (!user) return;
  try {
    const portfolio = await buildPortfolioForAppDashboard(user);
    if (!portfolio) {
      res.status(404).json({ error: "No Basemate Account found for this account." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(portfolio);
  } catch (err) {
    logger.error({ err }, "GET /api/app/portfolio");
    res.status(500).json({ error: "Couldn't load your portfolio." });
  }
});

// ── Add funds: build an embedded Apple Pay onramp for the signed-in wallet ────
// Returns headless payment link options the dashboard embeds in an
// OnrampPaymentFrame (Apple Pay opens in-place on basemate.app). Falls back to
// the hosted Coinbase onramp URL when the headless order can't be created.
const FUND_SESSION_TTL_MS = 10 * 60 * 1000;
router.get("/api/app/fund-session", async (req: Request, res: Response) => {
  const user = authed(req, res);
  if (!user) return;
  try {
    const embedded = await WalletAdapter.getEmbeddedWallet(user);
    const address = embedded?.address;
    if (!address) {
      res.status(404).json({ error: "No Basemate Account found for this account." });
      return;
    }

    const amountRaw = typeof req.query.amount === "string" ? Number(req.query.amount) : NaN;
    const amount = Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : 0;
    if (!amount) {
      res.status(400).json({ error: "Enter an amount greater than $0." });
      return;
    }

    const { ONRAMP_MIN_USD } = await import("@/wallet/onramp.js");
    if (amount < ONRAMP_MIN_USD) {
      res.status(400).json({ error: `Minimum fund amount is $${ONRAMP_MIN_USD}.` });
      return;
    }

    const { buildHeadlessFundLinks, buildHostedFallbackUrl } = await import("@/wallet/onramp.js");
    const { clientIpFromRequest } = await import("@/wallet/fundSessionCheckout.js");
    const expiresAt = new Date(Date.now() + FUND_SESSION_TTL_MS).toISOString();
    const clientIp = clientIpFromRequest(req);

    // Resolve the user's email for the Headless Onramp order: request param first,
    // then the CDP end-user's verified sign-in email, then any stored onramp data.
    let email = typeof req.query.email === "string" ? req.query.email.trim() : "";
    if (!email && embedded.cdpUserId) {
      try {
        const endUser = await cdp().endUser.getEndUser({ userId: embedded.cdpUserId });
        const emailMethod = endUser.authenticationMethods.find((m) => m.type === "email");
        if (emailMethod && "email" in emailMethod && emailMethod.email) {
          email = String(emailMethod.email).trim();
        }
      } catch (err) {
        logger.warn({ err }, "[fund-session] CDP getEndUser email lookup failed");
      }
    }
    if (!email) {
      const { OnrampUserDataAdapter } = await import("@/wallet/onrampUserData.js");
      const stored = await OnrampUserDataAdapter.get(user);
      if (stored?.email) email = stored.email.trim();
    }

    // Preferred: headless Apple Pay + Google Pay links embedded on basemate.app.
    if (email) {
      try {
        const now = new Date();
        const headless = await buildHeadlessFundLinks({
          senderId: user,
          address,
          amount: String(amount),
          email,
          agreementAcceptedAt: now,
          phoneNumberVerifiedAt: now,
          partnerUserRef: address.slice(0, 50),
          clientIp,
        });
        const { paymentLinkOptions } = headless;
        const hostedFallbackUrl = await buildHostedFallbackUrl({
          address,
          partnerUserRef: address.slice(0, 50),
          presetFiatAmount: amount,
          clientIp,
        });
        const { phoneForOnrampLimits, resolveCheckoutLimitState } = await import(
          "@/wallet/onrampLimits.js"
        );
        const limitState = await resolveCheckoutLimitState(phoneForOnrampLimits(user), {
          headlessBlockedReason: headless.headlessBlockedReason,
          headlessOptionCount: paymentLinkOptions.length,
        });
        if (paymentLinkOptions.length > 0 || hostedFallbackUrl) {
          res.setHeader("Cache-Control", "no-store");
          res.json({
            paymentLinkOptions,
            hostedFallbackUrl,
            expiresAt,
            headlessBlockedReason: limitState.headlessBlockedReason,
            limitUpgradeEligible: limitState.limitUpgradeEligible,
            limitUpgradeComplete: limitState.limitUpgradeComplete,
          });
          return;
        }
      } catch (err) {
        logger.warn({ err }, "[fund-session] headless onramp failed; falling back to hosted");
      }
    }

    // Fallback: the hosted Coinbase onramp uses a single-use session token that
    // can't be embedded in an iframe (it errors "already used" on load), so
    // return it as a redirect the client opens via navigation instead.
    const url = await buildHostedFallbackUrl({
      address,
      partnerUserRef: address.slice(0, 50),
      presetFiatAmount: amount,
      clientIp,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ redirectUrl: url });
  } catch (err) {
    logger.error({ err }, "GET /api/app/fund-session");
    res.status(500).json({ error: "Couldn't start Add funds right now." });
  }
});

// ── Record funding: log an "Added funds" entry once Coinbase confirms onramp ─
// The dashboard calls this when the embedded Apple Pay frame reports success.
// Onramp deposits happen off our rails (external Coinbase order), so they'd
// otherwise never appear in the activity feed.
router.post("/api/app/record-funding", json, async (req: Request, res: Response) => {
  const user = authed(req, res);
  if (!user) return;
  try {
    const amountRaw = Number(req.body?.amount);
    const amount = Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : 0;
    await recordOnrampFunding({ senderId: user, amountUsd: amount });
    await invalidatePortfolioSnapshot(user);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "POST /api/app/record-funding");
    res.status(500).json({ error: "Could not record funding." });
  }
});

router.get("/api/app/stocks", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  // Only stocks Wren can price; the rest would fail at the quote.
  // Most traded first (24h DEX volume); the app keeps this order.
  const [priceable, volumes] = await Promise.all([priceableSymbols(), stockVolumes24h()]);
  res.json({ items: sortByVolume(onlyPriceable(listPublicStocks(), priceable), volumes) });
});

// ── Contacts ────────────────────────────────────────────────────────────────
router.get("/api/app/contacts", async (req: Request, res: Response) => {
  const user = authed(req, res);
  if (!user) return;
  try {
    const contacts = await ContactsAdapter.listContacts(user);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      items: contacts.map((c) => ({
        id: String(c.id),
        name: c.name,
        phone: c.contact_phone ?? c.contact ?? null,
      })),
    });
  } catch (err) {
    logger.error({ err }, "GET /api/app/contacts");
    res.status(500).json({ error: "Could not load contacts." });
  }
});

router.post("/api/app/contacts", json, async (req: Request, res: Response) => {
  const user = authed(req, res);
  if (!user) return;
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
  if (!name) {
    res.status(400).json({ error: "A contact name is required." });
    return;
  }
  if (!phone) {
    res.status(400).json({ error: "A phone number is required." });
    return;
  }
  try {
    await ContactsAdapter.saveContact(user, name, phone || undefined);
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "POST /api/app/contacts");
    res.status(500).json({ error: "Could not save the contact." });
  }
});

/** Bulk contact import (for the native iOS app). Body: { contacts: [{name, phone}] }. */
router.post("/api/app/contacts/import", json, async (req: Request, res: Response) => {
  const user = authed(req, res);
  if (!user) return;
  const list = Array.isArray(req.body?.contacts) ? req.body.contacts : null;
  if (!list) {
    res.status(400).json({ error: "Expected a contacts array." });
    return;
  }
  let saved = 0;
  for (const c of list) {
    const name = typeof c?.name === "string" ? c.name.trim() : "";
    const phone = typeof c?.phone === "string" ? c.phone.trim() : "";
    if (!name) continue;
    try {
      await ContactsAdapter.saveContact(user, name, phone || undefined);
      saved += 1;
    } catch {
      // Skip individual failures so one bad row doesn't abort the import.
    }
  }
  res.json({ ok: true, saved });
});

export function mountAppApi(app: import("express").Express): void {
  app.use(router);
}
