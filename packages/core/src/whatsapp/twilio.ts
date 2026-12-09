// WhatsApp through Twilio (WHATSAPP_TRANSPORT=twilio).
//
// Twilio owns the WhatsApp sender for our number, so it receives messages and
// is the only app allowed to reply. Inbound: Twilio POSTs form fields to
// /twilio-webhook, signed with the account's auth token. Outbound: the
// Messages API with whatsapp:+E164 addresses.

import { createHmac, timingSafeEqual } from "node:crypto";

import { config } from "@/config/config.js";
import type { CloudEvent } from "./cloudApi.js";
import { WhatsappCloudError } from "./cloudApi.js";

export type TwilioParams = Record<string, string>;

/**
 * Twilio's signature: base64 HMAC-SHA1 over the full public URL followed by
 * every POST field, sorted by name, written as name + value.
 */
export function twilioSignature(url: string, params: TwilioParams, authToken: string): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

export function verifyTwilioSignature(
  url: string,
  params: TwilioParams,
  header: string | undefined,
  authToken: string,
): boolean {
  if (!header || !authToken || !url) return false;
  const a = Buffer.from(twilioSignature(url, params, authToken));
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

const stripWhatsapp = (address: string | undefined) => (address ?? "").replace(/^whatsapp:/i, "").trim();

/** Turns one Twilio webhook (a message or a status callback) into the bot's events. */
export function parseTwilioWebhook(params: TwilioParams): CloudEvent[] {
  const sid = params.MessageSid || params.SmsSid || "";
  if (!sid) return [];
  if (params.MessageStatus && !params.Body && !params.NumMedia) {
    const failed = params.MessageStatus === "failed" || params.MessageStatus === "undelivered";
    return [
      {
        type: "status",
        status: {
          id: sid,
          status: failed ? "failed" : params.MessageStatus,
          ...(params.ErrorCode ? { errors: [{ code: params.ErrorCode, message: params.ErrorMessage }] } : {}),
        },
      },
    ];
  }
  const from = stripWhatsapp(params.From);
  if (!from) return [];
  const media = Number(params.NumMedia || "0");
  const body = params.Body ?? "";
  // Quick-reply buttons arrive as ButtonText; plain text as Body.
  const content = params.ButtonText
    ? { type: "button", button: { text: params.ButtonText, payload: params.ButtonPayload } }
    : media > 0 && !body.trim()
      ? { type: "media" }
      : { type: "text", body };
  return [{ type: "message", message: { id: sid, from: from.startsWith("+") ? from : `+${from}`, content } }];
}

export async function sendTwilioText(args: { to: string; text: string }): Promise<void> {
  const { accountSid, authToken, apiKeySid, apiKeySecret, whatsappFrom } = config.twilio;
  const [user, pass] = apiKeySid && apiKeySecret ? [apiKeySid, apiKeySecret] : [accountSid, authToken];
  const to = args.to.startsWith("+") ? args.to : `+${args.to}`;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ From: `whatsapp:${whatsappFrom}`, To: `whatsapp:${to}`, Body: args.text }),
    signal: AbortSignal.timeout(config.whatsapp.requestTimeoutMs),
  });
  if (res.ok) return;
  const json = (await res.json().catch(() => ({}))) as { message?: string; code?: number };
  // 429 and 5xx can work later; 4xx (bad number, outside the 24h window) won't.
  const retryable = res.status === 429 || res.status >= 500;
  throw new WhatsappCloudError(json.message ?? `Twilio ${res.status}`, res.status, json.code, retryable);
}
