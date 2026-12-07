import { FetchError, fetchJson } from "./http.js";
import type { YahooQuote } from "../types/market.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import { parseEasternTimestamp } from "../utils/marketSession.js";
import { finalizeQuote } from "../utils/quoteValidation.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import { logger } from "../utils/logger.js";

export const PREMARKET_QUOTE_CONCURRENCY = 12;
export const PREMARKET_QUOTE_TIMEOUT_MS = 2_500;
/** The overlay returns whatever has resolved when this deadline expires. */
export const PREMARKET_QUOTE_DEADLINE_MS = 3_500;
export const PREMARKET_QUOTE_RETRY_BACKOFF_MS = 400;

/** Mega-caps and index ETFs are the slow Nasdaq calls, so they start first. */
const NASDAQ_LOOKUP_PRIORITY = [
  "AAPL",
  "META",
  "AMZN",
  "TSLA",
  "NVDA",
  "MSFT",
  "GOOGL",
  "AVGO",
  "AMD",
  "MU",
  "SPY",
  "QQQ",
];

const NASDAQ_ETF_SYMBOLS = new Set([
  "SPY",
  "QQQ",
  "IWM",
  "DIA",
  "VOO",
  "VTI",
  "VEA",
  "VWO",
  "EEM",
  "EFA",
  "SOXL",
  "SOXS",
  "SMH",
  "SOXX",
  "TQQQ",
  "SQQQ",
  "UPRO",
  "SPXU",
  "TNA",
  "TZA",
  "TECL",
  "TECS",
  "FAS",
  "FAZ",
  "LABU",
  "LABD",
  "UDOW",
  "SDOW",
  "XLK",
  "XLF",
  "XLV",
  "XLE",
  "XLI",
  "XLY",
  "XLP",
  "XLU",
  "XLRE",
  "XLB",
  "XLC",
  "ARKK",
  "HYG",
  "TLT",
  "GLD",
  "SLV",
  "USO",
]);

export function nasdaqAssetClass(symbol: string): "stocks" | "etf" {
  return NASDAQ_ETF_SYMBOLS.has(symbol.toUpperCase()) ? "etf" : "stocks";
}

export function orderPremarketLookups(symbols: string[]): string[] {
  const rank = (symbol: string): number => {
    const index = NASDAQ_LOOKUP_PRIORITY.indexOf(symbol);
    return index === -1 ? NASDAQ_LOOKUP_PRIORITY.length : index;
  };
  return [...symbols].sort((left, right) => rank(left) - rank(right));
}

/** A retry needs the backoff plus a short second attempt before the batch deadline. */
export function nasdaqRetryAllowed(deadlineAt: number, now = Date.now()): boolean {
  return deadlineAt - now >= PREMARKET_QUOTE_RETRY_BACKOFF_MS + 200;
}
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
  const orderedMisses = orderPremarketLookups(misses);

  const cacheHits = unique.length - misses.length;
  const latencies: number[] = [];
  const timeoutSymbols = new Set<string>();
  const settled = new Set<string>();
  if (misses.length > 0) {
    const deadlineMs = limits?.deadlineMs ?? PREMARKET_QUOTE_DEADLINE_MS;
    const perCallMs = limits?.timeoutMs ?? PREMARKET_QUOTE_TIMEOUT_MS;
    const deadlineAt = Date.now() + deadlineMs;
    const loadQuote =
      fetchQuote === fetchNasdaqPremarketQuote
        ? (symbol: string, timeoutMs: number) =>
            fetchNasdaqPremarketQuote(symbol, timeoutMs, deadlineAt)
        : fetchQuote;
    let closed = false;
    const markTimeout = (symbol: string, elapsedMs = 0): void => {
      if (timeoutSymbols.has(symbol) || quotes.has(symbol)) {
        return;
      }
      timeoutSymbols.add(symbol);
      logPremarketTimeout(symbol, elapsedMs);
    };
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        closed = true;
        resolve();
      }, deadlineMs);
      mapWithConcurrency(
        orderedMisses,
        limits?.concurrency ?? PREMARKET_QUOTE_CONCURRENCY,
        async (symbol) => {
          if (closed) {
            markTimeout(symbol);
            return;
          }
          const remaining = deadlineAt - Date.now();
          // Production deadlines skip only the last 200ms. A short deadline
          // still starts a call when a third of the window is left.
          const minStartMs = Math.min(200, Math.floor(deadlineMs / 3));
          if (remaining < minStartMs) {
            markTimeout(symbol);
            return;
          }
          const attemptMs = Math.min(perCallMs, remaining);
          const callStarted = Date.now();
          const quote = await withTimeout(loadQuote(symbol, attemptMs), remaining);
          const elapsed = Date.now() - callStarted;
          latencies.push(elapsed);
          settled.add(symbol);
          const usable = quote?.preMarketPrice != null && quote.preMarketPrice > 0 ? quote : null;
          if (usable) {
            cache.set(symbol, { quote: usable, storedAt: Date.now() });
            quotes.set(symbol, usable);
            return;
          }
          if (closed || elapsed >= remaining - 25) {
            markTimeout(symbol, elapsed);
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
    for (const symbol of orderedMisses) {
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

interface NasdaqAttemptRecord {
  status: number | null;
  latencyMs: number;
  errorType: string;
  assetClass: "stocks" | "etf";
}

const lastNasdaqAttempt = new Map<string, NasdaqAttemptRecord>();

function quoteErrorType(error: unknown): { status: number | null; errorType: string } {
  const status = error instanceof FetchError ? error.status ?? null : null;
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|aborted/i.test(message)) {
    return { status, errorType: "timeout" };
  }
  if (status != null) {
    return { status, errorType: `http_${status}` };
  }
  return { status, errorType: "fetch_error" };
}

function logPremarketTimeout(symbol: string, elapsedMs: number): void {
  const attempt = lastNasdaqAttempt.get(symbol.toUpperCase());
  logger.warn("[quotes] nasdaq premarket timeout", {
    symbol,
    status: attempt?.status ?? null,
    latencyMs: attempt?.latencyMs ?? elapsedMs,
    errorType: attempt?.errorType ?? "deadline",
    assetClass: attempt?.assetClass ?? nasdaqAssetClass(symbol),
  });
}

async function fetchNasdaqPremarketQuote(
  symbol: string,
  timeoutMs: number,
  deadlineAt = Date.now() + timeoutMs,
): Promise<YahooQuote | null> {
  const apiSymbol = nasdaqInfoSymbol(symbol);
  const assetClass = nasdaqAssetClass(symbol);
  const primary = await fetchNasdaqInfo(symbol, apiSymbol, assetClass, timeoutMs, deadlineAt);
  if (primary.quote) {
    return { ...primary.quote, symbol };
  }
  // Known ETFs are requested as assetclass=etf. A stocks payload that is not
  // a premarket print should not burn a second request. An empty stocks body
  // is how Nasdaq answers for an ETF that was not in the known list.
  if (assetClass === "etf" || (!primary.transportError && !primary.empty)) {
    return null;
  }
  const remaining = deadlineAt - Date.now();
  if (remaining < 200) {
    return null;
  }
  const etf = await fetchNasdaqInfo(
    symbol,
    apiSymbol,
    "etf",
    Math.min(timeoutMs, remaining),
    deadlineAt,
  );
  return etf.quote ? { ...etf.quote, symbol } : null;
}

async function fetchNasdaqInfo(
  symbol: string,
  apiSymbol: string,
  assetClass: "stocks" | "etf",
  timeoutMs: number,
  deadlineAt: number,
): Promise<{ quote: YahooQuote | null; transportError: boolean; empty: boolean }> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt === 1) {
      if (!nasdaqRetryAllowed(deadlineAt)) {
        break;
      }
      const backoff = Math.min(
        PREMARKET_QUOTE_RETRY_BACKOFF_MS,
        deadlineAt - Date.now() - 200,
      );
      await delay(Math.max(0, backoff));
    }
    const budget = Math.min(timeoutMs, deadlineAt - Date.now());
    if (budget < 200) {
      lastNasdaqAttempt.set(symbol.toUpperCase(), {
        status: null,
        latencyMs: 0,
        errorType: "deadline",
        assetClass,
      });
      break;
    }
    const started = Date.now();
    try {
      const data = await fetchJson<NasdaqInfoResponse>(
        `https://api.nasdaq.com/api/quote/${encodeURIComponent(apiSymbol)}/info?assetclass=${assetClass}`,
        { headers: NASDAQ_HEADERS },
        budget,
      );
      const quote = infoToPremarketQuote(apiSymbol, data);
      logNasdaqInfo(apiSymbol, assetClass, {
        status: 200,
        latencyMs: Date.now() - started,
        error: quote ? null : "premarket print rejected",
        data,
      });
      if (quote) {
        lastNasdaqAttempt.delete(symbol.toUpperCase());
      }
      return {
        quote,
        transportError: false,
        empty: data?.data?.primaryData?.lastSalePrice == null,
      };
    } catch (error) {
      lastError = error;
      const latencyMs = Date.now() - started;
      const typed = quoteErrorType(error);
      lastNasdaqAttempt.set(symbol.toUpperCase(), {
        status: typed.status,
        latencyMs,
        errorType: typed.errorType,
        assetClass,
      });
      logNasdaqInfo(apiSymbol, assetClass, {
        status: typed.status,
        latencyMs,
        error: error instanceof Error ? error.message : String(error),
        data: null,
      });
      const retryable = typed.errorType === "timeout" || typed.errorType === "http_429";
      if (attempt === 0 && retryable && nasdaqRetryAllowed(deadlineAt)) {
        continue;
      }
      return { quote: null, transportError: true, empty: true };
    }
  }
  logger.info("[quotes] nasdaq premarket", {
    symbol: apiSymbol,
    assetClass,
    error: lastError instanceof Error ? lastError.message : String(lastError ?? "deadline"),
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
