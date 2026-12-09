// WhatsApp webhooks: Meta Cloud API (WHATSAPP_TRANSPORT=meta) and Twilio (=twilio).
//
// GET  answers Meta's one-time URL check (hub.verify_token / hub.challenge).
// POST checks the signature, answers 200 at once (Meta retries anything slow
// or non-200), then hands the events to the bot.

import express, { type Router } from "express";

import { config } from "@/config/config.js";
import { logger } from "@/utils/logger.js";
import { parseCloudWebhook, verifyMetaSignature, type CloudEvent } from "./cloudApi.js";
import { parseTwilioWebhook, verifyTwilioSignature, type TwilioParams } from "./twilio.js";

type Sink = (event: CloudEvent) => Promise<void>;

let sink: Sink | null = null;

/** The bot registers here when it starts in Meta mode. */
export function setCloudEventSink(next: Sink | null): void {
  sink = next;
}

// Meta can deliver the same message more than once. Remember recent ids.
const SEEN_LIMIT = 5_000;
const seen = new Set<string>();
function firstTime(id: string): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value!);
  return true;
}

export function buildWhatsappWebhookRoute(): Router {
  const router = express.Router();

  router.get("/", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    if (mode === "subscribe" && config.whatsapp.verifyToken && token === config.whatsapp.verifyToken) {
      res.status(200).type("text/plain").send(String(challenge ?? ""));
      return;
    }
    res.sendStatus(403);
  });

  router.post("/", express.raw({ type: "*/*", limit: "2mb" }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (!verifyMetaSignature(raw, req.header("x-hub-signature-256"), config.whatsapp.appSecret)) {
      logger.warn("[WhatsApp] webhook signature check failed");
      res.sendStatus(401);
      return;
    }
    res.sendStatus(200);

    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    dispatch(parseCloudWebhook(body, config.whatsapp.phoneNumberId));
  });

  return router;
}

function dispatch(events: CloudEvent[]): void {
  const current = sink;
  if (!current) {
    if (events.length) logger.warn(`[WhatsApp] ${events.length} webhook event(s) dropped: bot not running`);
    return;
  }
  for (const event of events) {
    if (event.type === "message" && !firstTime(event.message.id)) continue;
    void current(event).catch((err) => logger.error({ err }, "[WhatsApp] webhook event failed"));
  }
}

/** Twilio WhatsApp webhook (WHATSAPP_TRANSPORT=twilio): form-encoded, signed with the auth token. */
export function buildTwilioWebhookRoute(): Router {
  const router = express.Router();
  router.post("/", express.urlencoded({ extended: false, limit: "1mb" }), (req, res) => {
    const params: TwilioParams = {};
    for (const [key, value] of Object.entries((req.body ?? {}) as Record<string, unknown>)) {
      if (typeof value === "string") params[key] = value;
    }
    // Behind a proxy (Railway, ngrok) rebuild the public URL Twilio signed.
    const proto = req.header("x-forwarded-proto")?.split(",")[0]?.trim() || req.protocol;
    const host = req.header("x-forwarded-host") || req.get("host");
    const url = config.twilio.webhookUrl || `${proto}://${host}${req.originalUrl}`;
    if (!verifyTwilioSignature(url, params, req.header("x-twilio-signature"), config.twilio.authToken)) {
      logger.warn("[WhatsApp] Twilio webhook signature check failed");
      res.sendStatus(403);
      return;
    }
    // An empty TwiML reply: we answer through the API, not inline.
    res.status(200).type("text/xml").send("<Response/>");
    dispatch(parseTwilioWebhook(params));
  });
  return router;
}
