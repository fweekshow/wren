// The claim card as a 1200×630 PNG (what iMessage and WhatsApp unfurl) and
// the /c/<code> page around it.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Resvg } from "@resvg/resvg-js";
import satori from "satori";

import { cardLine, cardTitle, holdText, type CardState, type ClaimCard } from "@/people/wrenClaim.js";

const assetDir = fileURLToPath(new URL("../../assets/", import.meta.url));
const fontDir = `${assetDir}fonts/`;
let fonts: { name: string; data: Buffer; weight: 500 | 800; style: "normal" }[] | null = null;
function loadFonts() {
  fonts ??= [
    { name: "Bricolage", data: readFileSync(`${fontDir}BricolageGrotesque_800ExtraBold.ttf`), weight: 800, style: "normal" },
    { name: "Bricolage", data: readFileSync(`${fontDir}BricolageGrotesque_500Medium.ttf`), weight: 500, style: "normal" },
  ];
  return fonts;
}

let touchIcon: Buffer | null = null;
/** The 180px app icon iOS shows beside a link (apple-touch-icon). */
export function touchIconPng(): Buffer {
  touchIcon ??= readFileSync(`${assetDir}apple-touch-icon.png`);
  return touchIcon;
}

const CARD_STATES: readonly CardState[] = ["waiting", "claimed", "returned", "sending", "delivered"];
export const isCardState = (s: string): s is CardState => (CARD_STATES as readonly string[]).includes(s);

/** Where a card's image lives. Keyed by state, so it never changes and caches forever. */
export const cardImagePath = (code: string, state: CardState) => `/c/${code}/card-${state}.png`;

type Node = { type: string; props: Record<string, unknown> & { children?: unknown } };
const el = (type: string, style: Record<string, unknown>, children?: unknown): Node => ({
  type,
  props: { style, children },
});

// Design tokens (apps/mobile/src/theme.ts).
const INK = "#0A0B0D";
const WHITE = "#FFFFFF";

/** The words on the card's pill. */
export function cardPill(state: CardState): string {
  switch (state) {
    case "claimed":
      return "Claimed";
    case "returned":
      return "Sent back";
    case "delivered":
      return "In their Wren";
    default:
      return "Get Wren to claim";
  }
}

const pngCache = new Map<string, Buffer>();

/**
 * Render the 1200×630 card: the stock's color edge to edge, who sent it, the
 * stock's badge, "$50 of Apple" big, and the pill. Cached by its content.
 */
export async function cardPng(card: ClaimCard): Promise<Buffer> {
  const key = JSON.stringify([card.from, card.amount, card.stockName, card.ticker, card.state, card.colors.bg]);
  const hit = pngCache.get(key);
  if (hit) return hit;

  const { bg, ink, soft } = card.colors;
  // On a light stock color the pill is ink; on blue or black it's white.
  const pillBg = ink === WHITE ? WHITE : INK;
  const pillInk = ink === WHITE ? (bg === INK ? INK : bg) : WHITE;
  const big = card.amount ? `${card.amount} of ${card.stockName}` : card.stockName;
  const bigSize = big.length <= 14 ? 136 : big.length <= 20 ? 112 : big.length <= 28 ? 88 : 72;
  const who = card.from ? `${card.from} sent you` : "You've been sent";
  const initial = (card.from ?? "").trim().slice(0, 1).toUpperCase();

  const tree = el(
    "div",
    {
      width: 1200,
      height: 630,
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: "64px 72px",
      background: bg,
      color: ink,
      fontFamily: "Bricolage",
    },
    [
      el("div", { display: "flex", justifyContent: "space-between", alignItems: "center" }, [
        el("div", { display: "flex", alignItems: "center" }, [
          ...(initial
            ? [
                el(
                  "div",
                  {
                    display: "flex",
                    width: 84,
                    height: 84,
                    borderRadius: 42,
                    background: WHITE,
                    color: INK,
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 42,
                    fontWeight: 800,
                    marginRight: 24,
                  },
                  initial,
                ),
              ]
            : []),
          el("div", { display: "flex", fontSize: 44, fontWeight: 500, letterSpacing: -0.9 }, who),
        ]),
        // The stock's badge: a white pill with its color dot and ticker.
        el(
          "div",
          {
            display: "flex",
            alignItems: "center",
            background: WHITE,
            color: INK,
            borderRadius: 999,
            padding: "14px 28px 14px 18px",
            fontSize: 34,
            fontWeight: 800,
            letterSpacing: 1,
          },
          [
            el("div", { display: "flex", width: 30, height: 30, borderRadius: 15, background: bg === WHITE ? INK : bg, marginRight: 14 }),
            el("div", { display: "flex" }, card.ticker),
          ],
        ),
      ]),
      el(
        "div",
        {
          display: "flex",
          fontSize: bigSize,
          fontWeight: 800,
          letterSpacing: -bigSize * 0.04,
          lineHeight: 0.98,
          maxWidth: 1056,
        },
        big,
      ),
      el("div", { display: "flex", justifyContent: "space-between", alignItems: "center" }, [
        el(
          "div",
          {
            display: "flex",
            background: pillBg,
            color: pillInk,
            borderRadius: 999,
            padding: "22px 44px",
            fontSize: 40,
            fontWeight: 800,
            letterSpacing: -0.8,
          },
          cardPill(card.state),
        ),
        el("div", { display: "flex", fontSize: 40, fontWeight: 800, letterSpacing: -1.2, color: soft }, "Wren"),
      ]),
    ],
  );

  const svg = await satori(tree as unknown as Parameters<typeof satori>[0], { width: 1200, height: 630, fonts: loadFonts() });
  const png = Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: 1200 } }).render().asPng());
  if (pngCache.size > 500) pngCache.delete(pngCache.keys().next().value as string);
  pngCache.set(key, png);
  return png;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

/** The /c/<code> page: Open Graph tags for the unfurl, the card, and the way into the app. */
export function claimPageHtml(args: {
  card: ClaimCard;
  pageUrl: string;
  /** Absolute https URL of the state-keyed card image. */
  imageUrl: string;
  /** Absolute URL of the 180px touch icon. */
  iconUrl?: string;
  appUrl: string;
  downloadUrl: string | null;
  /** WREN_APP_STORE_ID: adds Safari's App Store banner when set. */
  appStoreId?: string | null;
}): string {
  const { card } = args;
  const title = cardTitle(card);
  const line = cardLine(card);
  const open = card.state === "waiting" || card.state === "sending" || card.state === "delivered";
  const { bg, ink } = card.colors;
  const m = /^\$(.+)$/.exec(card.amount);
  const bigAmount = m
    ? `<div class="amt"><span class="d">$</span><span class="n">${esc(m[1])}</span></div>`
    : `<div class="amt"><span class="n" style="font-size:56px">${esc(card.amount || card.stockName)}</span></div>`;
  const headline =
    card.state === "claimed"
      ? "Already claimed."
      : card.state === "returned"
        ? "This one went back."
        : card.state === "delivered"
          ? "It's in your Wren."
          : `${card.from ?? "Someone"} sent you a stock.`;
  const appStoreId = args.appStoreId?.trim();
  const buttons = [
    card.state !== "delivered" && args.downloadUrl
      ? `<a class="btn primary" href="${esc(args.downloadUrl)}">Get Wren</a>`
      : "",
    `<a class="btn ${card.state === "delivered" || !args.downloadUrl ? "primary" : "secondary"}" href="${esc(args.appUrl)}">Open in Wren</a>`,
  ].join("");
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(line)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Wren">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(line)}">
<meta property="og:url" content="${esc(args.pageUrl)}">
<meta property="og:image" content="${esc(args.imageUrl)}">
<meta property="og:image:secure_url" content="${esc(args.imageUrl)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(title)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(line)}">
<meta name="twitter:image" content="${esc(args.imageUrl)}">
${args.iconUrl ? `<link rel="apple-touch-icon" sizes="180x180" href="${esc(args.iconUrl)}">\n` : ""}${appStoreId ? `<meta name="apple-itunes-app" content="app-id=${esc(appStoreId)}, app-argument=${esc(args.appUrl)}">\n` : ""}<meta name="theme-color" content="#FFFFFF">
<meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&family=DM+Mono:wght@500&display=swap" rel="stylesheet">
<style>
  body{margin:0;background:#fff;color:#0A0B0D;font-family:"Bricolage Grotesque",-apple-system,sans-serif}
  main{max-width:440px;margin:0 auto;padding:20px 16px 200px}
  .hero{border-radius:32px;background:${bg};color:${ink};padding:22px;display:flex;flex-direction:column;gap:22px}
  .top{display:flex;justify-content:space-between;align-items:center}
  .who{display:flex;align-items:center;gap:10px;font-size:17px;font-weight:700}
  .face{width:40px;height:40px;border-radius:20px;background:#fff;color:#0A0B0D;display:flex;align-items:center;justify-content:center;font-size:18px;font-weight:800}
  .tick{display:flex;align-items:center;gap:6px;background:#fff;color:#0A0B0D;border-radius:999px;padding:6px 12px 6px 8px;font:500 13px "DM Mono",monospace}
  .tick i{width:10px;height:10px;border-radius:5px;background:${bg === "#FFFFFF" ? "#0A0B0D" : bg}}
  .amt{display:flex;align-items:flex-start;letter-spacing:-.04em;line-height:1}
  .amt .d{font-size:34px;font-weight:700;margin-top:10px}
  .amt .n{font-size:88px;font-weight:800}
  .of{font-size:34px;font-weight:800;letter-spacing:-.03em;margin-top:2px}
  .hold{font-size:15px;opacity:.85}
  h1{font-size:34px;font-weight:800;letter-spacing:-.03em;line-height:1.05;margin:24px 8px 0}
  p{font-size:16px;line-height:1.4;color:#5B616E;margin:12px 8px 0}
  .pin{position:fixed;left:0;right:0;bottom:0;background:#fff;padding:14px 20px 34px;display:flex;flex-direction:column;gap:10px;max-width:440px;margin:0 auto}
  a.btn{height:60px;border-radius:999px;display:flex;align-items:center;justify-content:center;text-decoration:none;font-size:18px;font-weight:700}
  a.primary{background:#0000FF;color:#fff}
  a.secondary{background:#EEF0F3;color:#0A0B0D}
</style>
</head><body><main>
  <div class="hero">
    <div class="top">
      <div class="who"><span class="face">${esc((card.from ?? "W").slice(0, 1).toUpperCase())}</span>${esc(card.from ? `from ${card.from}` : "for you")}</div>
      <span class="tick"><i></i>${esc(card.ticker)}</span>
    </div>
    <div>${bigAmount}<div class="of">of ${esc(card.stockName)}</div></div>
    <div class="hold">${esc(line)}</div>
  </div>
  <h1>${esc(headline)}</h1>
  ${open && card.state !== "delivered" ? `<p>Get Wren and sign in with this phone number. It lands in your account, free, and you can send stocks to your people too. It’s held for you for ${esc(holdText(card.holdHours))}.</p>` : ""}
  ${open ? `<div class="pin">${buttons}</div>` : ""}
</main></body></html>`;
}
