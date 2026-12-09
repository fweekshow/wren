/**
 * Wren in chat. Wren isn't an assistant: people buy and send in the app.
 * In a chat Wren turns the chat on (connect code), honours STOP and HELP,
 * and answers anything else with one short pointer to the app, at most
 * once a day per person. Stock notices go out from wrenOutbound.ts.
 */
import { captureConnectText, connectReply } from "@/messaging/wrenConnect.js";
import { clearOptIn, readConnectState } from "@/messaging/wrenAccount.js";
import { stateHas, stateSet } from "@/state/conversationState.store.js";

export type WrenChannel = "imessage" | "whatsapp";

const NUDGE_TTL_SECONDS = 24 * 60 * 60;

export const WREN_STOP_REPLY =
  "Okay, Wren won't text you here anymore. Turn it back on anytime in the Wren app.";

export const WREN_HELP_REPLY =
  "Wren texts you here when someone sends you a stock. Questions? Email support@basemate.app. Reply STOP to stop these texts.";

function downloadUrl(): string | null {
  return process.env.WREN_DOWNLOAD_URL?.trim() || null;
}

export function wrenNudge(optedIn: boolean): string {
  const lead = optedIn
    ? "Hey 👋 I'm Wren. To buy and send stocks, open the Wren app."
    : "Hey 👋 I'm Wren. When someone sends you a stock, I'll text you here. To buy and send stocks, open the Wren app.";
  const url = downloadUrl();
  return url ? `${lead}\n${url}` : lead;
}

type Keyword = "stop" | "help" | null;

export function wrenKeyword(text: string): Keyword {
  const t = text.trim().toUpperCase();
  if (["STOP", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "STOPALL"].includes(t)) return "stop";
  if (t === "HELP" || t === "INFO") return "help";
  return null;
}

export interface WrenChatDeps {
  captureConnect: typeof captureConnectText;
  clearOptIn: typeof clearOptIn;
  readConnectState: typeof readConnectState;
  nudgedRecently: (key: string) => Promise<boolean>;
  markNudged: (key: string) => Promise<void>;
}

const defaultDeps: WrenChatDeps = {
  captureConnect: captureConnectText,
  clearOptIn,
  readConnectState,
  nudgedRecently: (key) => stateHas(key),
  markNudged: (key) => stateSet(key, 1, NUDGE_TTL_SECONDS),
};

/** What Wren says back, or null to stay quiet. */
export async function wrenReply(
  args: { senderId: string; text: string; channel: WrenChannel; isGroup?: boolean },
  deps: WrenChatDeps = defaultDeps,
): Promise<string | null> {
  const { senderId, text, channel } = args;

  const captured = await deps.captureConnect({
    senderId,
    text,
    channel,
    service: channel === "imessage" ? "iMessage" : null,
  });
  if (captured !== "not-connect") return connectReply(captured);

  // In a group chat Wren only answers connect codes.
  if (args.isGroup) return null;

  const keyword = wrenKeyword(text);
  if (keyword === "stop") {
    await deps.clearOptIn(senderId, channel);
    return WREN_STOP_REPLY;
  }
  if (keyword === "help") return WREN_HELP_REPLY;

  const key = `wren:nudge:${channel}:${senderId}`;
  if (await deps.nudgedRecently(key)) return null;
  await deps.markNudged(key);
  const state = await deps.readConnectState(senderId).catch(() => null);
  const optedIn = Boolean(
    channel === "whatsapp" ? state?.whatsappOptedInAt : state?.imessageOptedInAt,
  );
  return wrenNudge(optedIn);
}
