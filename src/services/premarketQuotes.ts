import { FetchError, fetchJson } from "./http.js";
import type { YahooQuote } from "../types/market.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import { parseEasternTimestamp } from "../utils/marketSession.js";
import { finalizeQuote } from "../utils/quoteValidation.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import { logger } from "../utils/logger.js";

export const PREMARKET_QUOTE_CONCURRENCY = 12;
export const PREMARKET_QUOTE_TIMEOUT_MS = 4_000;
/** The overlay returns whatever has resolved when this deadline expires. */
export const PREMARKET_QUOTE_DEADLINE_MS = 3_000;
export const PREMARKET_QUOTE_RETRY_BACKOFF_MS = 400;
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
  /** Median completed Nasdaq call. Null when every symbol was a cache hit. */
  p50Ms: number | null;
  maxMs: number | null;
  timeouts: number;
  latencies: number[];
}

export function clearPremarketQuoteCache(): void {
  cache.clear();
}

export function nasdaqInfoSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/-/g, ".");
}

/** Nasdaq's premarket status no longer contains the word "pre". */
export function isPremarketInfoStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized.includes("pre") || normalized.includes("global trading");
}

/**
 * One Nasdaq premarket quote per symbol. A symbol that does not answer before
 * the batch deadline is left missing instead of holding the rest of the call.
 * Only a real premarket print is cached. A miss is not stored.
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
  const latencies: number[] = [];
  const timeoutSymbols = new Set<string>();
  const settled = new Set<string>();
  if (misses.length > 0) {
    const deadlineMs = limits?.deadlineMs ?? PREMARKET_QUOTE_DEADLINE_MS;
    const perCallMs = limits?.timeoutMs ?? PREMARKET_QUOTE_TIMEOUT_MS;
    const deadlineAt = Date.now() + deadlineMs;
    let closed = false;
    const markTimeout = (symbol: string): void => {
      if (timeoutSymbols.has(symbol) || quotes.has(symbol)) {
        return;
      }
      timeoutSymbols.add(symbol);
    };
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        closed = true;
        resolve();
      }, deadlineMs);
      mapWithConcurrency(
        misses,
        limits?.concurrency ?? PREMARKET_QUOTE_CONCURRENCY,
        async (symbol) => {
          if (closed) {
            markTimeout(symbol);
            return;
          }
          const remaining = deadlineAt - Date.now();
          if (remaining < Math.min(200, deadlineMs)) {
            markTimeout(symbol);
            return;
          }
          const attemptMs = Math.min(perCallMs, remaining);
          const callBudget = Math.min(
            remaining,
            attemptMs * 2 + PREMARKET_QUOTE_RETRY_BACKOFF_MS,
          );
          const callStarted = Date.now();
          const quote = await withTimeout(fetchQuote(symbol, attemptMs), callBudget);
          const elapsed = Date.now() - callStarted;
          latencies.push(elapsed);
          if (closed) {
            markTimeout(symbol);
            return;
          }
          settled.add(symbol);
          const usable = quote?.preMarketPrice != null && quote.preMarketPrice > 0 ? quote : null;
          if (usable) {
            cache.set(symbol, { quote: usable, storedAt: Date.now() });
            quotes.set(symbol, usable);
            return;
          }
          if (elapsed >= callBudget - 25) {
            markTimeout(symbol);
          }
        },
      ).then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    });
    closed = true;
    for (const symbol of misses) {
      if (!quotes.has(symbol) && !settled.has(symbol)) {
        markTimeout(symbol);
      }
    }
  }

  const missing = unique.filter((symbol) => !quotes.has(symbol));
  const durationMs = Date.now() - started;
  const timing = summarizeLatencies(latencies);
  logger.info("[quotes] premarket quotes", {
    requested: unique.length,
    resolved: quotes.size,
    cacheHits,
    cacheMisses: misses.length,
    missing: missing.length,
    durationMs,
    p50Ms: timing.p50Ms,
    maxMs: timing.maxMs,
    timeouts: timeoutSymbols.size,
  });

  return {
    quotes,
    requested: unique,
    cacheHits,
    cacheMisses: misses.length,
    missing,
    durationMs,
    p50Ms: timing.p50Ms,
    maxMs: timing.maxMs,
    timeouts: timeoutSymbols.size,
    latencies,
  };
}

function summarizeLatencies(latencies: number[]): { p50Ms: number | null; maxMs: number | null } {
  if (latencies.length === 0) {
    return { p50Ms: null, maxMs: null };
  }
  const sorted = [...latencies].sort((left, right) => left - right);
  const mid = (sorted.length - 1) / 2;
  const low = sorted[Math.floor(mid)] ?? 0;
  const high = sorted[Math.ceil(mid)] ?? low;
  return {
    p50Ms: Math.round((low + high) / 2),
    maxMs: sorted[sorted.length - 1] ?? null,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableQuoteError(error: unknown): boolean {
  if (error instanceof FetchError && error.status === 429) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|429/i.test(message);
}

async function fetchNasdaqPremarketQuote(
  symbol: string,
  timeoutMs: number,
): Promise<YahooQuote | null> {
  const apiSymbol = nasdaqInfoSymbol(symbol);
  const started = Date.now();
  const stocks = await fetchNasdaqInfo(apiSymbol, "stocks", timeoutMs);
  if (stocks.quote) {
    return { ...stocks.quote, symbol };
  }
  // A stock payload that is not a premarket print should not burn a second
  // request. An empty stocks body is how Nasdaq answers for ETFs.
  if (!stocks.transportError && !stocks.empty) {
    return null;
  }
  const remaining = timeoutMs - (Date.now() - started);
  if (remaining < 200) {
    return null;
  }
  const etf = await fetchNasdaqInfo(apiSymbol, "etf", remaining);
  return etf.quote ? { ...etf.quote, symbol } : null;
}

async function fetchNasdaqInfo(
  apiSymbol: string,
  assetClass: "stocks" | "etf",
  timeoutMs: number,
): Promise<{ quote: YahooQuote | null; transportError: boolean; empty: boolean }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const started = Date.now();
    try {
      const data = await fetchJson<NasdaqInfoResponse>(
        `https://api.nasdaq.com/api/quote/${encodeURIComponent(apiSymbol)}/info?assetclass=${assetClass}`,
        { headers: NASDAQ_HEADERS },
        timeoutMs,
      );
      const quote = infoToPremarketQuote(apiSymbol, data);
      logNasdaqInfo(apiSymbol, assetClass, {
        status: 200,
        latencyMs: Date.now() - started,
        error: quote ? null : "premarket print rejected",
        data,
      });
      return {
        quote,
        transportError: false,
        empty: data?.data?.primaryData?.lastSalePrice == null,
      };
    } catch (error) {
      lastError = error;
      const latencyMs = Date.now() - started;
      logNasdaqInfo(apiSymbol, assetClass, {
        status: error instanceof FetchError ? error.status ?? null : null,
        latencyMs,
        error: error instanceof Error ? error.message : String(error),
        data: null,
      });
      if (attempt === 0 && isRetryableQuoteError(error)) {
        await delay(PREMARKET_QUOTE_RETRY_BACKOFF_MS);
        continue;
      }
      return { quote: null, transportError: true, empty: true };
    }
  }
  logger.info("[quotes] nasdaq premarket", {
    symbol: apiSymbol,
    assetClass,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });
  return { quote: null, transportError: true, empty: true };
}

function logNasdaqInfo(
  symbol: string,
  assetClass: "stocks" | "etf",
  details: {
    status: number | null;
    latencyMs: number;
    error: string | null;
    data: NasdaqInfoResponse | null;
  },
): void {
  const watched = symbol === "AVGO" || symbol === "NVDA" || symbol === "ANT";
  if (!watched && details.error == null) {
    return;
  }
  logger.info("[quotes] nasdaq premarket", {
    symbol,
    assetClass,
    status: details.status,
    latencyMs: details.latencyMs,
    error: details.error,
    marketStatus: details.data?.data?.marketStatus ?? null,
    primaryKeys: details.data?.data?.primaryData
      ? Object.keys(details.data.data.primaryData)
      : [],
    secondaryKeys: details.data?.data?.secondaryData
      ? Object.keys(details.data.data.secondaryData)
      : [],
  });
}

export function infoToPremarketQuote(
  symbol: string,
  data: NasdaqInfoResponse | null,
): YahooQuote | null {
  const status = data?.data?.marketStatus ?? "";
  if (!isPremarketInfoStatus(status)) {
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
