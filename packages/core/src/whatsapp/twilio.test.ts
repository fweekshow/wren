import { createHmac } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/config/config.js", () => ({
  config: {
    whatsapp: { requestTimeoutMs: 5000 },
    twilio: { accountSid: "AC123", authToken: "tok", apiKeySid: "", apiKeySecret: "", whatsappFrom: "+14159219687", webhookUrl: "" },
  },
}));

import { WhatsappCloudError } from "./cloudApi.js";
import { parseTwilioWebhook, sendTwilioText, twilioSignature, verifyTwilioSignature } from "./twilio.js";

const URL_ = "https://example.ngrok.dev/twilio-webhook";

describe("Twilio signature", () => {
  it("signs the URL plus fields sorted by name", () => {
    const params = { To: "whatsapp:+1", Body: "hi", From: "whatsapp:+2" };
    const expected = createHmac("sha1", "tok")
      .update(`${URL_}Bodyhi` + "Fromwhatsapp:+2" + "Towhatsapp:+1")
      .digest("base64");
    expect(twilioSignature(URL_, params, "tok")).toBe(expected);
  });

  it("accepts a matching signature and rejects anything else", () => {
    const params = { Body: "hi", From: "whatsapp:+18185306378" };
    const sig = twilioSignature(URL_, params, "tok");
    expect(verifyTwilioSignature(URL_, params, sig, "tok")).toBe(true);
    expect(verifyTwilioSignature(URL_, { ...params, Body: "hey" }, sig, "tok")).toBe(false);
    expect(verifyTwilioSignature(`${URL_}x`, params, sig, "tok")).toBe(false);
    expect(verifyTwilioSignature(URL_, params, undefined, "tok")).toBe(false);
    expect(verifyTwilioSignature(URL_, params, sig, "")).toBe(false);
  });
});

describe("parseTwilioWebhook", () => {
  it("turns an inbound WhatsApp text into a message event", () => {
    expect(
      parseTwilioWebhook({
        MessageSid: "SM1",
        From: "whatsapp:+18185306378",
        To: "whatsapp:+14159219687",
        Body: "Hey Wren",
        NumMedia: "0",
      }),
    ).toEqual([
      { type: "message", message: { id: "SM1", from: "+18185306378", content: { type: "text", body: "Hey Wren" } } },
    ]);
  });

  it("reads quick-reply buttons and media-only messages", () => {
    const [button] = parseTwilioWebhook({ MessageSid: "SM2", From: "whatsapp:+1", ButtonText: "Yes", ButtonPayload: "y" });
    expect(button).toMatchObject({ message: { content: { type: "button", button: { text: "Yes", payload: "y" } } } });
    const [media] = parseTwilioWebhook({ MessageSid: "SM3", From: "whatsapp:+1", Body: "", NumMedia: "1" });
    expect(media).toMatchObject({ message: { content: { type: "media" } } });
  });

  it("turns status callbacks into status events, marking undelivered as failed", () => {
    expect(
      parseTwilioWebhook({ MessageSid: "SM4", MessageStatus: "undelivered", ErrorCode: "63016", ErrorMessage: "window" }),
    ).toEqual([
      { type: "status", status: { id: "SM4", status: "failed", errors: [{ code: "63016", message: "window" }] } },
    ]);
  });

  it("ignores posts without a message id", () => {
    expect(parseTwilioWebhook({ Body: "hi" })).toEqual([]);
  });
});

describe("sendTwilioText", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts a WhatsApp message from our sender", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await sendTwilioText({ to: "+18185306378", text: "hello" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("From")).toBe("whatsapp:+14159219687");
    expect(body.get("To")).toBe("whatsapp:+18185306378");
    expect(body.get("Body")).toBe("hello");
  });

  it("marks 4xx as not worth retrying and 429 as retryable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 21211, message: "bad" }), { status: 400 })));
    await expect(sendTwilioText({ to: "+1", text: "x" })).rejects.toMatchObject({ retryable: false, code: 21211 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429 })));
    const err = await sendTwilioText({ to: "+1", text: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(WhatsappCloudError);
    expect(err.retryable).toBe(true);
  });
});
