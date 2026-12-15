import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { listSpotBuyableOffers, STOCK_CATALOG } from "@/discovery/doppler/stockCatalog.js";
import {
  allWeekFeedFor,
  catalogNavFeeds,
  mergeNavFeeds,
  navFeedFor,
  navFeeds,
  parseChainlinkDirectory,
  parseNavFeeds,
  resetNavFeedsCache,
  withNavFeed,
} from "./navFeeds.js";

const offer = (symbol: string) => STOCK_CATALOG.find((o) => o.symbol === symbol)!;
const AAPL = offer("AAPLc");
const UBER = offer("UBERc");
const NEW_FEED = "0x1111111111111111111111111111111111111111";

/** Coinbase's response shape, with the given [token, feed] pairs. */
const official = (pairs: [string, string][]) =>
  new Response(JSON.stringify({ nav_feeds: pairs.map(([c, f]) => ({ contract_address: c, nav_feed_address: f })) }), {
    status: 200,
  });

/** Chainlink's directory shape: rows with a name and a proxy address. */
const directory = (rows: [string, string][]) =>
  new Response(JSON.stringify(rows.map(([name, proxyAddress]) => ({ name, proxyAddress }))), { status: 200 });
const AMD = offer("AMDc");
const DIR_FEED = "0x2222222222222222222222222222222222222222";

const listed = async () => withNavFeed(listSpotBuyableOffers(), await navFeeds()).map((o) => o.symbol);

describe("parseNavFeeds", () => {
  it("maps token → feed, matching addresses case-insensitively", () => {
    const feeds = parseNavFeeds({
      nav_feeds: [{ contract_address: AAPL.address.toUpperCase().replace("0X", "0x"), nav_feed_address: AAPL.feedAddress }],
    })!;
    expect(feeds.get(AAPL.address.toLowerCase())).toBe(AAPL.feedAddress);
  });

  it("skips bad rows and rejects a bad body", () => {
    expect(parseNavFeeds({ nav_feeds: [{ contract_address: AAPL.address, nav_feed_address: "nope" }, {}] })!.size).toBe(0);
    expect(parseNavFeeds({ error: "x" })).toBeNull();
    expect(parseNavFeeds(null)).toBeNull();
  });
});

describe("parseChainlinkDirectory", () => {
  it("maps Coinbase stock feeds to catalog tokens, with or without / USD", () => {
    const feeds = parseChainlinkDirectory([
      { name: "Coinbase AMD / USD", proxyAddress: DIR_FEED },
      { name: "Coinbase AAPL", proxyAddress: NEW_FEED },
    ])!;
    expect(feeds.get(AMD.address.toLowerCase())).toBe(DIR_FEED);
    expect(feeds.get(AAPL.address.toLowerCase())).toBe(NEW_FEED);
  });

  it("skips 24/7 variants, other feeds, unknown tickers and bad rows", () => {
    const feeds = parseChainlinkDirectory([
      { name: "Coinbase NVDA (24/7)", proxyAddress: DIR_FEED },
      { name: "ETH / USD", proxyAddress: DIR_FEED },
      { name: "Coinbase ZZZZ / USD", proxyAddress: DIR_FEED },
      { name: "Coinbase AMD / USD", proxyAddress: "nope" },
      {},
    ])!;
    expect(feeds.size).toBe(0);
    expect(parseChainlinkDirectory({ feeds: [] })).toBeNull();
  });
});

describe("parseChainlinkDirectory, 24/7", () => {
  it("picks only the (24/7) feeds", () => {
    const NVDA = offer("NVDAc");
    const feeds = parseChainlinkDirectory(
      [
        { name: "Coinbase NVDA (24/7)", proxyAddress: DIR_FEED },
        { name: "Coinbase NVDA", proxyAddress: NEW_FEED },
        { name: "Coinbase AMD / USD", proxyAddress: NEW_FEED },
      ],
      { allWeek: true },
    )!;
    expect(feeds.size).toBe(1);
    expect(feeds.get(NVDA.address.toLowerCase())).toBe(DIR_FEED);
  });
});

describe("mergeNavFeeds", () => {
  it("adds directory-only feeds and keeps Coinbase's address on a conflict", () => {
    const coinbase = new Map([[AAPL.address.toLowerCase(), AAPL.feedAddress!]]);
    const dir = new Map([
      [AAPL.address.toLowerCase(), DIR_FEED],
      [AMD.address.toLowerCase(), DIR_FEED],
    ]) as Map<string, `0x${string}`>;
    const merged = mergeNavFeeds(coinbase as Map<string, `0x${string}`>, dir)!;
    expect(merged.get(AAPL.address.toLowerCase())).toBe(AAPL.feedAddress);
    expect(merged.get(AMD.address.toLowerCase())).toBe(DIR_FEED);
  });

  it("is null when neither source has anything", () => {
    expect(mergeNavFeeds(null, null)).toBeNull();
    expect(mergeNavFeeds(new Map(), null)).toBeNull();
  });
});

describe("listing gate", () => {
  const fetchMock = vi.fn();
  // Coinbase's list comes from fetchMock; Chainlink's directory from dirMock
  // (down unless a test says otherwise).
  const dirMock = vi.fn();
  beforeEach(() => {
    resetNavFeedsCache();
    fetchMock.mockReset();
    dirMock.mockReset();
    dirMock.mockImplementation(async () => new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      String(url).includes("reference-data-directory") ? dirMock(url, init) : fetchMock(url, init),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("lists a stock whose token is on Coinbase's feed list", async () => {
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!]]));
    expect(await listed()).toEqual(["AAPLc"]);
  });

  it("hides a stock with no feed on the list", async () => {
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!]]));
    expect(await listed()).not.toContain("UBERc");
    expect(await navFeedFor(UBER.address)).toBeNull();
  });

  it("lists a stock by itself once Coinbase adds its feed, and returns that feed", async () => {
    expect(UBER.feedAddress).toBeNull();
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!], [UBER.address, NEW_FEED]]));
    expect(await listed()).toEqual(expect.arrayContaining(["AAPLc", "UBERc"]));
    expect(await navFeedFor(UBER.address)).toBe(NEW_FEED);
  });

  it("falls back to the catalog's feeds when the fetch fails", async () => {
    fetchMock.mockRejectedValue(new Error("timeout"));
    const withCatalogFeed = listSpotBuyableOffers().filter((o) => o.feedAddress).map((o) => o.symbol);
    expect(withCatalogFeed.length).toBeGreaterThan(0);
    expect(await listed()).toEqual(withCatalogFeed);
    expect(await listed()).not.toContain("UBERc");
  });

  it("falls back on an error status or an empty list too", async () => {
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    expect((await navFeeds()).size).toBe(catalogNavFeeds().size);
    resetNavFeedsCache();
    fetchMock.mockResolvedValueOnce(official([]));
    expect((await navFeeds()).size).toBe(catalogNavFeeds().size);
  });

  it("lists a stock Chainlink's directory has before Coinbase's list does", async () => {
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!]]));
    dirMock.mockImplementation(async () => directory([["Coinbase AMD / USD", DIR_FEED]]));
    expect(await listed()).toEqual(expect.arrayContaining(["AAPLc", "AMDc"]));
    expect(await navFeedFor(AMD.address)).toBe(DIR_FEED);
  });

  it("uses the directory alone when Coinbase's list is down", async () => {
    fetchMock.mockRejectedValue(new Error("timeout"));
    dirMock.mockImplementation(async () => directory([["Coinbase AMD / USD", DIR_FEED]]));
    expect(await listed()).toEqual(["AMDc"]);
  });

  it("gives a stock's 24/7 feed, but only for a stock with a regular feed", async () => {
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!]]));
    dirMock.mockImplementation(async () =>
      directory([
        ["Coinbase AAPL (24/7)", DIR_FEED],
        ["Coinbase UBER (24/7)", NEW_FEED],
      ]),
    );
    expect(await allWeekFeedFor(AAPL.address)).toBe(DIR_FEED);
    expect(await allWeekFeedFor(UBER.address)).toBeNull();
    expect(await listed()).not.toContain("UBERc");
  });

  it("has no 24/7 feeds when the directory is down", async () => {
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!]]));
    expect(await allWeekFeedFor(AAPL.address)).toBeNull();
  });

  it("caches the official list", async () => {
    fetchMock.mockResolvedValue(official([[AAPL.address, AAPL.feedAddress!]]));
    await navFeeds();
    await navFeeds();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
