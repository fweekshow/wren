/**
 * Inbound chat for Wren (iMessage and WhatsApp). Wren replies are decided in
 * wrenChat.ts; there is no assistant behind this. The Basemate handler that
 * used to live here is kept in git at the `basemate-archive` tag.
 */
import { singleBubbleTextOutbound } from "@/imessage/outbound.js";
import type { ImessageHandler } from "@/messaging/handler.types.js";
import { wrenReply } from "@/messaging/wrenChat.js";

export function createWrenHandler(
  options: { platform?: "imessage" | "whatsapp" } = {},
): ImessageHandler {
  const channel = options.platform ?? "imessage";
  return {
    async handleInboundText({ senderId, text, isGroup = false }) {
      const reply = await wrenReply({ senderId, text, channel, isGroup });
      return reply ? [singleBubbleTextOutbound(reply)] : [];
    },
    async handleInboundContact() {
      return "Thanks! To send them a stock, open the Wren app.";
    },
    async hasPendingInteraction() {
      return false;
    },
  };
}
