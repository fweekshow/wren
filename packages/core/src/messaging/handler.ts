/**
 * Inbound chat for Wren (iMessage and WhatsApp). Wren replies are decided in
 * wrenChat.ts; there is no assistant behind this. The Basemate handler that
 * used to live here is kept in git at the `basemate-archive` tag.
 */
import { singleBubbleTextOutbound, type ImessageOutbound } from "@/imessage/outbound.js";
import { wrenReply } from "@/messaging/wrenChat.js";

export interface ImessageInboundParams {
  senderId: string;
  conversationId: string;
  dmConversationId?: string;
  isGroup?: boolean;
  deliveryPhone?: string;
  groupParticipants?: unknown[];
  text: string;
}

export interface ImessageHandler {
  handleInboundText(params: ImessageInboundParams): Promise<ImessageOutbound[]>;
  handleInboundContact(params: { senderId: string; name?: string; phone?: string }): Promise<string>;
  hasPendingInteraction(params: { senderId: string; conversationId: string }): Promise<boolean>;
}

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
