import type { YahooQuote } from "../types/market.js";
import { FetchError, fetchJson } from "./http.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import { parseEasternTimestamp } from "../utils/marketSession.js";
import { finalizeQuote } from "../utils/quoteValidation.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import { logger } from "../utils/logger.js";

export const PREMARKET_OVERLAY_CONCURRENCY = 8;
export const PREMARKET_OVERLAY_TIMEOUT_MS = 3_000;
/** Nasdaq drops watchlist rows past this size without an error. */
export const NASDAQ_WATCHLIST_LIMIT = 20;

const NASDAQ_HEADERS = {
  Accept: "application/json",
  Origin: "https://www.nasdaq.com",
  Referer: "https://www.nasdaq.com/",
};

export interface OverlayRequestSymbol {
  symbol: string;
  assetClass: "stocks" | "etf";
}

interface NasdaqWatchlistRow {
  symbol?: string;
  companyName?: string;
  lastSalePrice?: string;
  netChange?: string;
  percentageChange?: string;
  lastTradeTimestamp?: string;
  lastTradeTimestampDateTime?: string;
  volume?: string;
  marketStatus?: string;
}

interface NasdaqWatchlistResponse {
  data?: NasdaqWatchlistRow[] | null;
}

export function nasdaqWatchlistSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/-/g, ".");
}

export function planPremarketOverlayRequests(symbols: string[]): OverlayRequestSymbol[][] {
  const upper = [...new Set(symbols.map((symbol) => symbol.toUpperCase()))];
  const stocks = upper.map((symbol) => ({ symbol, assetClass: "stocks" as const }));
  const etfs = upper.map((symbol) => ({ symbol, assetClass: "etf" as const }));
  return [...chunk(stocks, NASDAQ_WATCHLIST_LIMIT), ...chunk(etfs, NASDAQ_WATCHLIST_LIMIT)];
}

export function shouldRetryOverlay(error: unknown): boolean {
  if (!(error instanceof FetchError)) {
    return false;
  }
  return error.status == null || error.status >= 500;
}

export function watchlistRowToQuote(
  row: NasdaqWatchlistRow,
  alias: ReadonlyMap<string, string>,
): YahooQuote | null {
  const rawSymbol = row.symbol?.toUpperCase();
  if (!rawSymbol) {
    return null;
  }
  const symbol = alias.get(rawSymbol) ?? rawSymbol;
  const price = parseNumber(row.lastSalePrice);
  const changePercent = parsePercent(row.percentageChange);
  const status = (row.marketStatus ?? "").toLowerCase();
  if (!status.includes("pre") || price == null || price <= 0 || changePercent == null) {
    return null;
  }

  const denominator = 1 + changePercent / 100;
  const previousClose =
    denominator === 0 ? null : Number((price / denominator).toFixed(4));
  const change =
    signedChange(row.netChange) ??
    (previousClose == null ? null : Number((price - previousClose).toFixed(4)));
  const asOf = parseWatchlistTimestamp(row.lastTradeTimestamp, row.lastTradeTimestampDateTime);

  return finalizeQuote({
    symbol,
    price,
    change,
    changePercent,
    previousClose,
    preMarketPrice: price,
    preMarketChangePercent: changePercent,
    sessionChangePercent: null,
    volume: parseVolume(row.volume ?? null),
    shortName: row.companyName ?? symbol,
    source: "Nasdaq",
    asOf,
    isDelayed: false,
    multiSourceAgree: false,
    fallbackOnly: true,
    providerTimestamps: {
      nasdaq: {
        iso: asOf,
        rawField: "lastTradeTimestamp",
        rawValue: row.lastTradeTimestamp,
      },
    },
  });
}

export function preferOverlayQuotes(
  hits: Array<{ quote: YahooQuote; assetClass: "stocks" | "etf" }>,
): Map<string, YahooQuote> {
  const chosen = new Map<string, { quote: YahooQuote; assetClass: "stocks" | "etf" }>();
  for (const hit of hits) {
    if (hit.quote.preMarketPrice == null || hit.quote.preMarketPrice <= 0) {
      continue;
    }
    const current = chosen.get(hit.quote.symbol);
    if (!current || (current.assetClass === "etf" && hit.assetClass === "stocks")) {
      chosen.set(hit.quote.symbol, hit);
    }
  }
  return new Map([...chosen].map(([symbol, hit]) => [symbol, hit.quote]));
}

export async function fetchPremarketOverlayQuotes(
  symbols: string[],
  timeoutForAttempt: () => number,
): Promise<{
  quotes: Map<string, YahooQuote>;
  requests: number;
  failedRequests: number;
  retried: number;
}> {
  return collectPremarketOverlay(symbols, timeoutForAttempt, fetchWatchlistChunk);
}

export async function collectPremarketOverlay(
  symbols: string[],
  timeoutForAttempt: () => number,
  fetchChunk: (chunk: OverlayRequestSymbol[], timeoutMs: number) => Promise<YahooQuote[]>,
): Promise<{
  quotes: Map<string, YahooQuote>;
  requests: number;
  failedRequests: number;
  retried: number;
}> {
  const chunks = planPremarketOverlayRequests(symbols);
  const hits: Array<{ quote: YahooQuote; assetClass: "stocks" | "etf" }> = [];
  let failedRequests = 0;
  let retried = 0;

  await mapWithConcurrency(chunks, PREMARKET_OVERLAY_CONCURRENCY, async (chunk) => {
    const assetClass = chunk[0]?.assetClass ?? "stocks";
    const outcome = await fetchChunkWithRetry(chunk, timeoutForAttempt, fetchChunk);
    if (outcome.retried) {
      retried += 1;
    }
    if (!outcome.ok) {
      failedRequests += 1;
      logger.warn("[quotes] premarket overlay chunk failed", {
        symbols: chunk.length,
        assetClass,
        retried: outcome.retried,
      });
      return;
    }
    for (const quote of outcome.quotes) {
      hits.push({ quote, assetClass });
    }
  });

  return {
    quotes: preferOverlayQuotes(hits),
    requests: chunks.length,
    failedRequests,
    retried,
  };
}

async function fetchChunkWithRetry(
  chunk: OverlayRequestSymbol[],
  timeoutForAttempt: () => number,
  fetchChunk: (chunk: OverlayRequestSymbol[], timeoutMs: number) => Promise<YahooQuote[]>,
): Promise<{ ok: boolean; retried: boolean; quotes: YahooQuote[] }> {
  const timeoutMs = Math.min(PREMARKET_OVERLAY_TIMEOUT_MS, timeoutForAttempt());
  if (timeoutMs < 200) {
    return { ok: false, retried: false, quotes: [] };
  }

  try {
    return { ok: true, retried: false, quotes: await fetchChunk(chunk, timeoutMs) };
  } catch (error) {
    if (!shouldRetryOverlay(error)) {
      return { ok: false, retried: false, quotes: [] };
    }
    const retryTimeout = Math.min(PREMARKET_OVERLAY_TIMEOUT_MS, timeoutForAttempt());
    if (retryTimeout < 200) {
      return { ok: false, retried: false, quotes: [] };
    }
    try {
      return { ok: true, retried: true, quotes: await fetchChunk(chunk, retryTimeout) };
    } catch {
      return { ok: false, retried: true, quotes: [] };
    }
  }
}

async function fetchWatchlistChunk(
  chunk: OverlayRequestSymbol[],
  timeoutMs: number,
): Promise<YahooQuote[]> {
  const alias = new Map<string, string>();
  const params: string[] = [];
  for (const item of chunk) {
    const apiSymbol = nasdaqWatchlistSymbol(item.symbol);
    alias.set(apiSymbol, item.symbol);
    params.push(`symbol=${encodeURIComponent(apiSymbol)}|${item.assetClass}`);
  }
  const url = `https://api.nasdaq.com/api/quote/watchlist?${params.join("&")}`;
  const data = await fetchJson<NasdaqWatchlistResponse>(url, { headers: NASDAQ_HEADERS }, timeoutMs);
  const rows = Array.isArray(data.data) ? data.data : [];
  const quotes: YahooQuote[] = [];
  for (const row of rows) {
    const quote = watchlistRowToQuote(row, alias);
    if (quote) {
      quotes.push(quote);
    }
  }
  return quotes;
}

function parseWatchlistTimestamp(raw?: string, iso?: string): string | null {
  if (raw) {
    const eastern = parseEasternTimestamp(raw);
    if (eastern) {
      return eastern.toISOString();
    }
  }
  if (!iso) {
    return null;
  }
  const trimmed = iso.replace(/(\.\d{3})\d+/, "$1");
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}
