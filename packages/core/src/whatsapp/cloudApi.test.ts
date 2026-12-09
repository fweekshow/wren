import { createHmac } from "node:crypto";

import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/config/config.js", () => ({
  config: {
    whatsapp: {
      accessToken: "token",
      phoneNumberId: "PHONE_ID",
      appSecret: "app-secret",
      verifyToken: "verify-me",
      graphVersion: "v21.0",
      requestTimeoutMs: 5000,
      transport: "meta",
    },
  },
}));
vi.mock("@/utils/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { parseCloudWebhook, verifyMetaSignature } from "./cloudApi.js";
import { buildWhatsappWebhookRoute, setCloudEventSink } from "./webhook.route.js";

const sign = (body: string, secret = "app-secret") =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const textPayload = (id: string, body: string, phoneId = "PHONE_ID") => ({
  object: "whatsapp_business_account",
  entry: [
    {
      changes: [
        {
          field: "messages",
          value: {
            metadata: { phone_number_id: phoneId },
            messages: [{ id, from: "14155550100", type: "text", text: { body } }],
          },
        },
      ],
    },
  ],
});

describe("verifyMetaSignature", () => {
  it("accepts Meta's signature and rejects anything else", () => {
    const body = Buffer.from('{"a":1}');
    expect(verifyMetaSignature(body, sign('{"a":1}'), "app-secret")).toBe(true);
    expect(verifyMetaSignature(body, sign('{"a":1}', "other"), "app-secret")).toBe(false);
    expect(verifyMetaSignature(body, undefined, "app-secret")).toBe(false);
    expect(verifyMetaSignature(body, "sha1=abc", "app-secret")).toBe(false);
  });
});

describe("parseCloudWebhook", () => {
  it("reads a text message with a + number", () => {
    expect(parseCloudWebhook(textPayload("wamid.1", "Hey Wren 👋 my code is 47RW8M"), "PHONE_ID")).toEqual([
      {
        type: "message",
        message: { id: "wamid.1", from: "+14155550100", content: { type: "text", body: "Hey Wren 👋 my code is 47RW8M" } },
      },
    ]);
  });

  it("ignores other numbers on the same app", () => {
    expect(parseCloudWebhook(textPayload("wamid.2", "hi", "OTHER"), "PHONE_ID")).toEqual([]);
  });

  it("maps button replies, contacts and statuses", () => {
    const events = parseCloudWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "PHONE_ID" },
                  messages: [
                    { id: "b", from: "1", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "yes", title: "Yes" } } },
                    { id: "c", from: "1", type: "contacts", contacts: [{ name: { formatted_name: "Maya" }, phones: [{ wa_id: "14155550111" }] }] },
                  ],
                  statuses: [{ id: "s", status: "failed", errors: [{ code: 131026, title: "Undeliverable" }] }],
                },
              },
            ],
          },
        ],
      },
      "PHONE_ID",
    );
    expect(events).toEqual([
      { type: "message", message: { id: "b", from: "+1", content: { type: "interactive", interactive: { type: "button_reply", reply: { id: "yes", title: "Yes", description: undefined, responseJson: undefined } } } } },
      { type: "message", message: { id: "c", from: "+1", content: { type: "contacts", contacts: [{ name: { formattedName: "Maya", firstName: undefined, lastName: undefined }, phones: [{ phone: "+14155550111" }] }] } } },
      { type: "status", status: { id: "s", status: "failed", errors: [{ code: "131026", title: "Undeliverable", message: undefined }] } },
    ]);
  });
});

describe("webhook route", () => {
  const received: unknown[] = [];
  let base = "";
  let server: ReturnType<ReturnType<typeof express>["listen"]>;

  beforeAll(async () => {
    const app = express();
    app.use("/whatsapp-webhook", buildWhatsappWebhookRoute());
    setCloudEventSink(async (e) => void received.push(e));
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/whatsapp-webhook`;
  });
  afterAll(() => {
    setCloudEventSink(null);
    server.close();
  });

  it("answers Meta's URL check only with the right token", async () => {
    const ok = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=123`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("123");
    const bad = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=123`);
    expect(bad.status).toBe(403);
  });

  it("rejects unsigned posts and delivers signed ones once", async () => {
    const body = JSON.stringify(textPayload("wamid.dup", "hi"));
    const unsigned = await fetch(base, { method: "POST", body, headers: { "content-type": "application/json" } });
    expect(unsigned.status).toBe(401);

    for (let i = 0; i < 2; i++) {
      const res = await fetch(base, {
        method: "POST",
        body,
        headers: { "content-type": "application/json", "x-hub-signature-256": sign(body) },
      });
      expect(res.status).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(1);
  });
});
