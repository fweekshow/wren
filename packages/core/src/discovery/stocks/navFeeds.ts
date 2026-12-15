// Which tokenized stocks have a Chainlink price feed. Two sources: Coinbase's
// official list, and Chainlink's own feed directory for Base, which gets new
// stock feeds before Coinbase's list does. Coinbase's list wins where both
// name a feed. Wren lists only stocks with a feed: it's the official on-chain price (24/5),
// while a stock with only an Aerodrome pool can sit at a stale price nobody
// trades. When Coinbase adds a feed for a token already in the catalog, the
// stock shows up by itself and its feed is used for history.

import { getAddress, type Address } from "viem";

import { STOCK_CATALOG } from "@/discovery/doppler/stockCatalog.js";
import { logger } from "@/utils/logger.js";

const NAV_FEEDS_URL = "https://api.coinbase.com/v1/tokenized-stocks/nav-feeds";
const CHAINLINK_DIRECTORY_URL = "https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json";
const CACHE_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const TIMEOUT_MS = 4000;

/** token contract (lowercase) → feed address. */
export type NavFeeds = Map<string, Address>;

export function parseNavFeeds(json: unknown): NavFeeds | null {
  const list = (json as { nav_feeds?: unknown } | null)?.nav_feeds;
  if (!Array.isArray(list)) return null;
  const feeds: NavFeeds = new Map();
  for (const row of list as { contract_address?: unknown; nav_feed_address?: unknown }[]) {
    try {
      if (typeof row.contract_address !== "string" || typeof row.nav_feed_address !== "string") continue;
      feeds.set(row.contract_address.toLowerCase(), getAddress(row.nav_feed_address));
    } catch {
      // Malformed address: skip the row.
    }
  }
  return feeds;
}

/**
 * Chainlink's Base directory → token → feed, for Coinbase stock feeds in our
 * catalog. By default the 24/5 feeds ("Coinbase AMD / USD", "Coinbase AAPL");
 * with allWeek, the "(24/7)" ones ("Coinbase NVDA (24/7)"), which keep
 * pricing nights, weekends and holidays.
 */
export function parseChainlinkDirectory(json: unknown, opts: { allWeek?: boolean } = {}): NavFeeds | null {
  if (!Array.isArray(json)) return null;
  const bySymbol = new Map(STOCK_CATALOG.map((o) => [o.symbol, o.address.toLowerCase()] as const));
  const pattern = opts.allWeek
    ? /^Coinbase ([A-Z][A-Z0-9.]*)(?: \/ USD)? \(24\/7\)$/
    : /^Coinbase ([A-Z][A-Z0-9.]*)(?: \/ USD)?$/;
  const feeds: NavFeeds = new Map();
  for (const row of json as { name?: unknown; proxyAddress?: unknown }[]) {
    if (typeof row?.name !== "string" || typeof row.proxyAddress !== "string") continue;
    const m = pattern.exec(row.name.trim());
    const token = m ? bySymbol.get(`${m[1]}c`) : undefined;
    if (!token) continue;
    try {
      feeds.set(token, getAddress(row.proxyAddress));
    } catch {
      // Malformed address: skip the row.
    }
  }
  return feeds;
}

/** Both sources together; Coinbase's address wins when both list a token. */
export function mergeNavFeeds(coinbase: NavFeeds | null, directory: NavFeeds | null): NavFeeds | null {
  if (!coinbase?.size && !directory?.size) return null;
  return new Map([...(directory ?? []), ...(coinbase ?? [])]);
}

/** The catalog's own feed addresses: the fallback when Coinbase can't be reached. */
export function catalogNavFeeds(): NavFeeds {
  const feeds: NavFeeds = new Map();
  for (const o of STOCK_CATALOG) if (o.feedAddress) feeds.set(o.address.toLowerCase(), getAddress(o.feedAddress));
  return feeds;
}

type FeedCache = { at: number; feeds: NavFeeds; allWeek: NavFeeds; official: boolean };
let cache: FeedCache | null = null;
let inflight: Promise<FeedCache> | null = null;

async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const nonEmpty = (feeds: NavFeeds | null) => (feeds?.size ? feeds : null);

async function fetchOfficial(): Promise<{ feeds: NavFeeds | null; allWeek: NavFeeds | null }> {
  const [coinbaseJson, directoryJson] = await Promise.all([fetchJson(NAV_FEEDS_URL), fetchJson(CHAINLINK_DIRECTORY_URL)]);
  const coinbase = nonEmpty(parseNavFeeds(coinbaseJson));
  const directory = nonEmpty(parseChainlinkDirectory(directoryJson));
  if (!coinbase) logger.warn("[navFeeds] Coinbase feed list unavailable");
  if (!directory) logger.warn("[navFeeds] Chainlink feed directory unavailable");
  return {
    feeds: mergeNavFeeds(coinbase, directory),
    allWeek: directoryJson ? nonEmpty(parseChainlinkDirectory(directoryJson, { allWeek: true })) : null,
  };
}

/**
 * Coinbase's and Chainlink's feeds, cached for an hour. If the fetch fails, the
 * catalog's `feedAddress` values stand in (retried after 5 minutes).
 */
async function loadFeeds(): Promise<FeedCache> {
  if (cache && Date.now() - cache.at < (cache.official ? CACHE_MS : RETRY_MS)) return cache;
  inflight ??= fetchOfficial()
    .then(({ feeds: official, allWeek }) => {
      if (!official) logger.warn("[navFeeds] no feed list reachable; using the catalog's feeds");
      // Keep the last official lists over the catalog if a refresh fails.
      const feeds = official ?? (cache?.official ? cache.feeds : catalogNavFeeds());
      const next: FeedCache = {
        at: Date.now(),
        feeds,
        allWeek: allWeek ?? cache?.allWeek ?? new Map(),
        official: Boolean(official),
      };
      cache = next;
      return next;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export async function navFeeds(): Promise<NavFeeds> {
  return (await loadFeeds()).feeds;
}

/**
 * A token's 24/7 Chainlink feed (prices nights, weekends and holidays), or
 * null. Only stocks that also have a regular feed count, so a 24/7 feed never
 * lists a stock on its own.
 */
export async function allWeekFeedFor(tokenAddress: string): Promise<Address | null> {
  const { feeds, allWeek } = await loadFeeds();
  const key = tokenAddress.toLowerCase();
  return feeds.has(key) ? (allWeek.get(key) ?? null) : null;
}

/** A token's Chainlink feed, or null when it has none. */
export async function navFeedFor(tokenAddress: string): Promise<Address | null> {
  return (await navFeeds()).get(tokenAddress.toLowerCase()) ?? null;
}

/** Only the stocks with a Chainlink feed. */
export function withNavFeed<T extends { address: string }>(items: T[], feeds: NavFeeds): T[] {
  return items.filter((i) => feeds.has(i.address.toLowerCase()));
}

/** For tests. */
export function resetNavFeedsCache(): void {
  cache = null;
  inflight = null;
}
