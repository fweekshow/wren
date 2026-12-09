// WhatsApp through Meta's Cloud API directly, no Photon in between.
//
// Inbound: Meta POSTs to our webhook (see webhook.route.ts). We check the
// X-Hub-Signature-256 header against the app secret, then turn the payload
// into the same events the bot already handles.
// Outbound: Graph API calls with a system-user token.

import { createHmac, timingSafeEqual } from "node:crypto";

import { config } from "@/config/config.js";
import type { WhatsappInboundContent } from "./inbound.js";

export type CloudInboundEvent = {
  type: "message";
  message: { id: string; from: string; content: WhatsappInboundContent };
};

export type CloudStatusEvent = {
  type: "status";
  status: {
    id: string;
    status: string;
    errors?: Array<{ code?: string; title?: string; message?: string }>;
  };
};

export type CloudEvent = CloudInboundEvent | CloudStatusEvent;

/** Graph API error. Retryable means a later attempt may work. */
export class WhatsappCloudError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | undefined,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "WhatsappCloudError";
  }
}

/** Meta signs the exact body bytes: `sha256=<hex HMAC with the app secret>`. */
export function verifyMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !appSecret) return false;
  const [scheme, given] = header.split("=", 2);
  if (scheme !== "sha256" || !given) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(given, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

type MetaMessage = {
  id?: string;
  from?: string;
  type?: string;
  text?: { body?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
    nfm_reply?: { response_json?: string };
  };
  button?: { text?: string; payload?: string };
  contacts?: Array<{
    name?: { formatted_name?: string; first_name?: string; last_name?: string };
    phones?: Array<{ phone?: string; wa_id?: string }>;
  }>;
};

type MetaStatus = {
  id?: string;
  status?: string;
  errors?: Array<{ code?: number | string; title?: string; message?: string }>;
};

type MetaWebhook = {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        messages?: MetaMessage[];
        statuses?: MetaStatus[];
      };
    }>;
  }>;
};

function toContent(message: MetaMessage): WhatsappInboundContent {
  const type = message.type ?? "unknown";
  switch (type) {
    case "text":
      return { type, body: message.text?.body };
    case "interactive": {
      const i = message.interactive ?? {};
      const reply = i.button_reply ?? i.list_reply;
      return {
        type,
        interactive: {
          type: i.type,
          reply: {
            id: reply?.id,
            title: reply?.title,
            description: i.list_reply?.description,
            responseJson: i.nfm_reply?.response_json,
          },
        },
      };
    }
    case "button":
      return { type, button: { text: message.button?.text, payload: message.button?.payload } };
    case "contacts":
      return {
        type,
        contacts: (message.contacts ?? []).map((c) => ({
          name: {
            formattedName: c.name?.formatted_name,
            firstName: c.name?.first_name,
            lastName: c.name?.last_name,
          },
          phones: (c.phones ?? []).map((p) => ({ phone: p.phone ?? (p.wa_id ? `+${p.wa_id}` : undefined) })),
        })),
      };
    default:
      return { type };
  }
}

/**
 * Turns a webhook payload into events. Only changes for our own number count,
 * since one app can receive webhooks for several numbers.
 */
export function parseCloudWebhook(body: unknown, phoneNumberId: string): CloudEvent[] {
  const payload = body as MetaWebhook;
  if (payload?.object !== "whatsapp_business_account") return [];
  const events: CloudEvent[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages" || !change.value) continue;
      const forNumber = change.value.metadata?.phone_number_id;
      if (phoneNumberId && forNumber && forNumber !== phoneNumberId) continue;
      for (const m of change.value.messages ?? []) {
        if (!m.id || !m.from) continue;
        events.push({ type: "message", message: { id: m.id, from: `+${m.from.replace(/^\+/, "")}`, content: toContent(m) } });
      }
      for (const s of change.value.statuses ?? []) {
        if (!s.id || !s.status) continue;
        events.push({
          type: "status",
          status: {
            id: s.id,
            status: s.status,
            errors: s.errors?.map((e) => ({ code: e.code === undefined ? undefined : String(e.code), title: e.title, message: e.message })),
          },
        });
      }
    }
  }
  return events;
}

async function graph(path: string, body: Record<string, unknown>): Promise<unknown> {
  const { accessToken, graphVersion, requestTimeoutMs } = config.whatsapp;
  const res = await fetch(`https://graph.facebook.com/${graphVersion}/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } };
  if (!res.ok || json.error) {
    const code = json.error?.code;
    // 4 / 80007 / 130429 are rate limits; 5xx is Meta having a moment.
    const retryable = res.status >= 500 || code === 4 || code === 80007 || code === 130429;
    throw new WhatsappCloudError(json.error?.message ?? `Graph API ${res.status}`, res.status, code, retryable);
  }
  return json;
}

export async function sendCloudText(args: { to: string; text: string; replyTo?: string }): Promise<void> {
  await graph(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: args.to.replace(/^\+/, ""),
    ...(args.replyTo ? { context: { message_id: args.replyTo } } : {}),
    type: "text",
    text: { body: args.text, preview_url: args.text.includes("https://") },
  });
}

export async function markCloudRead(messageId: string): Promise<void> {
  await graph(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: "whatsapp",
    status: "read",
    message_id: messageId,
  });
}
