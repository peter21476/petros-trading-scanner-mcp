import { fetchJson } from "./http.js";
import type { YahooQuote } from "../types/market.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import { parseEasternTimestamp } from "../utils/marketSession.js";
import { finalizeQuote } from "../utils/quoteValidation.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import { logger } from "../utils/logger.js";

export const PREMARKET_QUOTE_CONCURRENCY = 10;
export const PREMARKET_QUOTE_TIMEOUT_MS = 1_500;
/** Stop the whole batch before a second wave of timeouts can pass 2s. */
export const PREMARKET_QUOTE_DEADLINE_MS = 1_800;
export const PREMARKET_QUOTE_TTL_MS = 20_000;

const NASDAQ_HEADERS = {
  Accept: "application/json",
  Origin: "https://www.nasdaq.com",
  Referer: "https://www.nasdaq.com/",
};

interface NasdaqQuoteFields {
  lastSalePrice?: string;
  netChange?: string;
  percentageChange?: string;
  volume?: string;
  lastTradeTimestamp?: string;
  isRealTime?: boolean;
}

interface NasdaqInfoResponse {
  data?: {
    symbol?: string;
    companyName?: string;
    marketStatus?: string;
    primaryData?: NasdaqQuoteFields;
    secondaryData?: NasdaqQuoteFields;
  };
}

interface CacheEntry {
  quote: YahooQuote | null;
  storedAt: number;
}

const cache = new Map<string, CacheEntry>();

export interface PremarketQuoteBatch {
  quotes: Map<string, YahooQuote>;
  /** Symbols this call was asked for, including cache hits. */
  requested: string[];
  cacheHits: number;
  cacheMisses: number;
  missing: string[];
  durationMs: number;
}

export function clearPremarketQuoteCache(): void {
  cache.clear();
}

export function nasdaqInfoSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/-/g, ".");
}

/**
 * One Nasdaq premarket quote per symbol. A symbol that does not answer before
 * the batch deadline is left missing instead of holding the rest of the call.
 * Successful and failed attempts stay in memory for 20 seconds.
 */
export async function getPremarketQuotes(
  symbols: string[],
  fetchQuote: (symbol: string, timeoutMs: number) => Promise<YahooQuote | null> = fetchNasdaqPremarketQuote,
  limits?: { timeoutMs?: number; deadlineMs?: number; concurrency?: number },
): Promise<PremarketQuoteBatch> {
  const started = Date.now();
  const unique = [...new Set(symbols.map((symbol) => symbol.toUpperCase()))];
  const quotes = new Map<string, YahooQuote>();
  const misses: string[] = [];

  for (const symbol of unique) {
    const cached = cache.get(symbol);
    if (cached && started - cached.storedAt < PREMARKET_QUOTE_TTL_MS) {
      if (cached.quote?.preMarketPrice != null && cached.quote.preMarketPrice > 0) {
        quotes.set(symbol, cached.quote);
      }
      continue;
    }
    cache.delete(symbol);
    misses.push(symbol);
  }

  const cacheHits = unique.length - misses.length;
  if (misses.length > 0) {
    const deadlineMs = limits?.deadlineMs ?? PREMARKET_QUOTE_DEADLINE_MS;
    const perCallMs = limits?.timeoutMs ?? PREMARKET_QUOTE_TIMEOUT_MS;
    const deadlineAt = Date.now() + deadlineMs;
    await mapWithConcurrency(
      misses,
      limits?.concurrency ?? PREMARKET_QUOTE_CONCURRENCY,
      async (symbol) => {
      const remaining = deadlineAt - Date.now();
      if (remaining < Math.min(200, deadlineMs)) {
        return;
      }
      const timeoutMs = Math.min(perCallMs, remaining);
      const quote = await withTimeout(fetchQuote(symbol, timeoutMs), timeoutMs);
      const usable = quote?.preMarketPrice != null && quote.preMarketPrice > 0 ? quote : null;
      cache.set(symbol, { quote: usable, storedAt: Date.now() });
      if (usable) {
        quotes.set(symbol, usable);
      }
    });
  }

  const missing = unique.filter((symbol) => !quotes.has(symbol));
  const durationMs = Date.now() - started;
  logger.info("[quotes] premarket quotes", {
    requested: unique.length,
    resolved: quotes.size,
    cacheHits,
    cacheMisses: misses.length,
    missing: missing.length,
    durationMs,
  });

  return {
    quotes,
    requested: unique,
    cacheHits,
    cacheMisses: misses.length,
    missing,
    durationMs,
  };
}

async function fetchNasdaqPremarketQuote(
  symbol: string,
  timeoutMs: number,
): Promise<YahooQuote | null> {
  const apiSymbol = nasdaqInfoSymbol(symbol);
  const started = Date.now();
  for (const assetClass of ["stocks", "etf"] as const) {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining < 200) {
      return null;
    }
    const quote = await fetchNasdaqInfo(apiSymbol, assetClass, remaining);
    if (quote) {
      return { ...quote, symbol };
    }
  }
  return null;
}

async function fetchNasdaqInfo(
  apiSymbol: string,
  assetClass: "stocks" | "etf",
  timeoutMs: number,
): Promise<YahooQuote | null> {
  try {
    const data = await fetchJson<NasdaqInfoResponse>(
      `https://api.nasdaq.com/api/quote/${encodeURIComponent(apiSymbol)}/info?assetclass=${assetClass}`,
      { headers: NASDAQ_HEADERS },
      timeoutMs,
    );
    return infoToPremarketQuote(apiSymbol, data);
  } catch (error) {
    logger.debug("[quotes] premarket info failed", {
      symbol: apiSymbol,
      assetClass,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export function infoToPremarketQuote(
  symbol: string,
  data: NasdaqInfoResponse | null,
): YahooQuote | null {
  const status = (data?.data?.marketStatus ?? "").toLowerCase();
  if (!status.includes("pre")) {
    return null;
  }
  const primary = data?.data?.primaryData;
  const secondary = data?.data?.secondaryData;
  const price = parseNumber(primary?.lastSalePrice);
  const changePercent = parsePercent(primary?.percentageChange);
  if (price == null || price <= 0 || changePercent == null) {
    return null;
  }
  const secondaryPrice = parseNumber(secondary?.lastSalePrice);
  const change = signedChange(primary?.netChange);
  const previousClose =
    secondaryPrice ??
    (change == null ? null : Number((price - change).toFixed(4)));
  const asOf = primary?.lastTradeTimestamp
    ? parseEasternTimestamp(primary.lastTradeTimestamp)?.toISOString() ?? null
    : null;

  return finalizeQuote({
    symbol,
    price,
    change,
    changePercent,
    previousClose,
    preMarketPrice: price,
    preMarketChangePercent: changePercent,
    sessionChangePercent: parsePercent(secondary?.percentageChange),
    volume: parseVolume(primary?.volume ?? null),
    shortName: data?.data?.companyName ?? symbol,
    source: "Nasdaq",
    asOf,
    isDelayed: primary?.isRealTime === false,
    multiSourceAgree: false,
    fallbackOnly: true,
    providerTimestamps: {
      nasdaq: {
        iso: asOf,
        rawField: "lastTradeTimestamp",
        rawValue: primary?.lastTradeTimestamp,
      },
    },
  });
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}
