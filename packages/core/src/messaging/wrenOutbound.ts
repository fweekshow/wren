import { createClient } from "@photon-ai/whatsapp-business";
import { sendCloudText } from "@/whatsapp/cloudApi.js";

import { config } from "@/config/config.js";
import { logger } from "@/utils/logger.js";
import { outboundChannel } from "@/messaging/wrenAccount.js";
import { listPushTokens } from "@/messaging/wrenAccount.js";

export async function sendPush(senderId: string, title: string, body: string): Promise<void> {
  const tokens = await listPushTokens(senderId);
  if (tokens.length === 0) return;
  await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(
      tokens.map((to) => ({
        to,
        title,
        body,
        sound: "default",
      })),
    ),
  }).catch((err) => {
    logger.warn({ err }, "[wren] push failed");
  });
}

export async function sendWhatsappNotice(args: {
  phone: string;
  message: string;
  templateVars?: { senderName: string; amountUsd: string; symbol: string; giftId: string };
}): Promise<void> {
  if (!config.whatsapp.accessToken || !config.whatsapp.phoneNumberId) {
    throw new Error("WhatsApp is not configured.");
  }
  const channel = await outboundChannel(args.phone);
  // WhatsApp policy: a business may only message people who opted in to it.
  // "template" means this person never texted Wren or connected a chat, so
  // send nothing; the sender shares the link from their own phone instead.
  if (channel === "template") {
    logger.info({ phone: args.phone }, "[wren] recipient not opted in; leaving it to the sender");
    return;
  }
  if (config.whatsapp.transport === "meta") {
    await sendCloudText({ to: args.phone, text: args.message });
    return;
  }
  const client = createClient({
    accessToken: config.whatsapp.accessToken,
    phoneNumberId: config.whatsapp.phoneNumberId,
    appSecret: config.whatsapp.appSecret,
  });
  await client.messages.send({
    to: args.phone.replace(/^\+/, ""),
    text: { body: args.message, previewUrl: args.message.includes("https://") },
  });
}

export async function routeRecipientNotice(args: {
  phone: string;
  message: string;
  sendImessage: (phone: string, message: string) => Promise<void>;
  templateVars?: { senderName: string; amountUsd: string; symbol: string; giftId: string };
}): Promise<"whatsapp" | "imessage" | "share"> {
  const channel = await outboundChannel(args.phone);
  // Never message someone who hasn't opted in (WhatsApp policy, and iMessage
  // spam reports). The app shows the sender a "Send them the link" button.
  if (channel === "template") return "share";
  if (channel === "imessage") {
    await args.sendImessage(args.phone, args.message);
    return channel;
  }
  try {
    await sendWhatsappNotice({
      phone: args.phone,
      message: args.message,
    });
    return channel;
  } catch (err) {
    logger.warn({ err }, "[wren] whatsapp notice failed, falling back");
    await args.sendImessage(args.phone, args.message);
    return "imessage";
  }
}

/**
 * After a Wren send lands: tell the recipient on the chat they turned on
 * (WhatsApp first, then iMessage), with the /c/ link that unfurls into the
 * claim card. Nobody who hasn't opted in gets a message; the sender's own
 * Text/WhatsApp buttons cover them.
 */
export async function noticeWrenSend(giftId: string): Promise<"whatsapp" | "imessage" | "share" | "skip"> {
  const { StockGiftAdapter } = await import("@/wallet/stockGift.js");
  const { cardFor, cardTitle, claimLink } = await import("@/people/wrenClaim.js");
  const { sendFundingConfirmDm } = await import("@/wallet/fundingNotify.js");
  const row = await StockGiftAdapter.get(giftId);
  const recipient = row?.intent.recipient as { kind?: string; phone?: string | null } | undefined;
  const phone = recipient?.phone;
  if (!row || !row.giftTxHash || !phone) return "skip";
  const [card, link] = await Promise.all([cardFor(row), claimLink(row.id)]);
  const onWren = recipient?.kind === "wallet";
  const message = [`${cardTitle(card)}${onWren ? ". It's in your Wren." : "."}`, link].join("\n\n");
  return routeRecipientNotice({
    phone,
    message,
    sendImessage: async (p, m) => {
      const ok = await sendFundingConfirmDm(p, m);
      if (!ok) throw new Error("iMessage sender not running here");
    },
  });
}
