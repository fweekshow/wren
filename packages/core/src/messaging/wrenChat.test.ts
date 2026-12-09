import { describe, expect, it, vi } from "vitest";

vi.mock("@/messaging/wrenConnect.js", () => ({
  captureConnectText: vi.fn(),
  connectReply: (r: string) => (r === "on" ? "You're all set 👋" : "Hmm, that code didn't work."),
}));
vi.mock("@/messaging/wrenAccount.js", () => ({ clearOptIn: vi.fn(), readConnectState: vi.fn() }));
vi.mock("@/state/conversationState.store.js", () => ({ stateHas: vi.fn(), stateSet: vi.fn() }));

import { WREN_HELP_REPLY, WREN_STOP_REPLY, wrenReply, type WrenChatDeps } from "./wrenChat.js";

function deps(over: Partial<WrenChatDeps> = {}): WrenChatDeps & { seen: Set<string> } {
  const seen = new Set<string>();
  return {
    seen,
    captureConnect: vi.fn(async () => "not-connect" as const),
    clearOptIn: vi.fn(async () => {}),
    readConnectState: vi.fn(async () => null),
    nudgedRecently: async (k) => seen.has(k),
    markNudged: async (k) => {
      seen.add(k);
    },
    ...over,
  };
}

const base = { senderId: "+18185306378", channel: "whatsapp" as const };

describe("wrenReply", () => {
  it("answers a connect code", async () => {
    const d = deps({ captureConnect: vi.fn(async () => "on" as const) });
    expect(await wrenReply({ ...base, text: "Hey Wren 👋 my code is 47RW8M" }, d)).toBe("You're all set 👋");
  });

  it("STOP turns the chat off", async () => {
    const d = deps();
    expect(await wrenReply({ ...base, text: " stop " }, d)).toBe(WREN_STOP_REPLY);
    expect(d.clearOptIn).toHaveBeenCalledWith("+18185306378", "whatsapp");
  });

  it("HELP gets the help line", async () => {
    expect(await wrenReply({ ...base, text: "HELP" }, deps())).toBe(WREN_HELP_REPLY);
  });

  it("nudges once, then stays quiet", async () => {
    const d = deps();
    const first = await wrenReply({ ...base, text: "hi" }, d);
    expect(first).toContain("I'm Wren");
    expect(first).toContain("I'll text you here");
    expect(await wrenReply({ ...base, text: "hi again" }, d)).toBeNull();
  });

  it("skips the 'I'll text you' part when already on", async () => {
    const d = deps({
      readConnectState: vi.fn(async () => ({
        phone: base.senderId,
        imessageOptedInAt: null,
        imessageService: null,
        whatsappOptedInAt: "2026-12-09T00:00:00Z",
        whatsappDisplayName: null,
      })),
    });
    const reply = await wrenReply({ ...base, text: "yo" }, d);
    expect(reply).toContain("open the Wren app");
    expect(reply).not.toContain("I'll text you here");
  });

  it("stays quiet in groups unless it's a connect code", async () => {
    expect(await wrenReply({ ...base, text: "hi", isGroup: true }, deps())).toBeNull();
  });
});
