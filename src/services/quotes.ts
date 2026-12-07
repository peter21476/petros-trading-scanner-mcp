import { CACHE_TTL, getCached } from "./cache.js";
import { safeFetchJson } from "./http.js";
import {
  fetchAlphaVantageQuote,
  fetchAlphaVantageQuotes,
  isAlphaVantageEnabled,
} from "./alphaVantage.js";
import {
  fetchFinnhubQuote,
  fetchFinnhubQuotes,
  isFinnhubEnabled,
} from "./finnhub.js";
import { fetchYahooSparkQuote, fetchYahooSparkQuotes } from "./yahooSpark.js";
import type { FinvizHomepageData, ProviderTimestamps, SnapshotStock, SourceQuality, YahooQuote } from "../types/market.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import {
  detectMarketSession,
  easternWallTimeToUtc,
  getEasternDateKey,
  parseEasternTimestamp,
} from "../utils/marketSession.js";
import { finalizeQuote } from "../utils/quoteValidation.js";
import {
  countBySourceQuality,
  isFinvizSource,
  isNasdaqSource,
  isPrimaryApiSource,
  resolveSourceQuality,
  stampQuoteSourceQuality,
} from "../utils/quoteConfidence.js";
import { getRateLimitedSources, isYahooRateLimited } from "../utils/yahooRateLimit.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import { logger } from "../utils/logger.js";
import {
  getPremarketQuotes,
  isPremarketInfoStatus,
  type PremarketQuoteBatch,
} from "./premarketQuotes.js";
import { baselineFromPrint, rememberAlternateBaseline, rememberSourceClose } from "./quoteBaseline.js";

const QUOTE_RETRY_DELAY_MS = 400;

interface NasdaqQuoteFields {
  lastSalePrice?: string;
  netChange?: string;
  percentageChange?: string;
  volume?: string;
  lastTradeTimestamp?: string;
  isRealTime?: boolean;
}

interface NasdaqQuoteResponse {
  data?: {
    symbol?: string;
    companyName?: string;
    marketStatus?: string;
    primaryData?: NasdaqQuoteFields;
    secondaryData?: NasdaqQuoteFields;
  };
}

function parseNasdaqTimestamp(value?: string): string | null {
  if (!value) {
    return null;
  }

  const eastern = parseEasternTimestamp(value);
  if (eastern) {
    return eastern.toISOString();
  }

  const hasTime = /\d{1,2}:\d{2}/.test(value);
  if (!hasTime) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      const dateKey = getEasternDateKey(new Date(parsed));
      return easternWallTimeToUtc(dateKey, 16, 0).toISOString();
    }
  }

  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function mergeProviderTimestamps(
  a?: ProviderTimestamps,
  b?: ProviderTimestamps,
): ProviderTimestamps {
  return {
    finnhub: a?.finnhub ?? b?.finnhub,
    nasdaq: a?.nasdaq ?? b?.nasdaq,
    yahoo: a?.yahoo ?? b?.yahoo,
    finviz: a?.finviz ?? b?.finviz,
  };
}

export interface FinvizSnapshotContext {
  topGainers: SnapshotStock[];
  topLosers: SnapshotStock[];
  unusualVolume: SnapshotStock[];
  majorNews: SnapshotStock[];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const NASDAQ_HEADERS = {
  Accept: "application/json",
  Origin: "https://www.nasdaq.com",
  Referer: "https://www.nasdaq.com/",
};

async function fetchNasdaqQuote(
  symbol: string,
  assetClass: "stocks" | "etf",
  timeoutMs = 15_000,
): Promise<YahooQuote | null> {
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=${assetClass}`;
  const data = await safeFetchJson<NasdaqQuoteResponse>(
    url,
    { headers: NASDAQ_HEADERS },
    timeoutMs,
  );

  const primary = data?.data?.primaryData;
  const secondary = data?.data?.secondaryData;
  if (!primary?.lastSalePrice) {
    return null;
  }

  const price = parseNumber(primary.lastSalePrice);
  const changePercent = parsePercent(primary.percentageChange);
  const change = signedChange(primary.netChange);
  const volume = parseVolume(primary.volume ?? null);
  const status = data?.data?.marketStatus ?? "";
  const isPremarket = isPremarketInfoStatus(status);
  const isAfterHours = status.toLowerCase().includes("after");
  const secondaryPrice = parseNumber(secondary?.lastSalePrice);
  const secondaryPercent = parsePercent(secondary?.percentageChange);
  const previousClose =
    (isPremarket || isAfterHours) && secondaryPrice != null
      ? secondaryPrice
      : price != null && change != null
        ? Number((price - change).toFixed(4))
        : secondaryPrice;

  if (price == null && changePercent == null) {
    return null;
  }

  const nasdaqRaw = primary.lastTradeTimestamp;
  const nasdaqAsOf = parseNasdaqTimestamp(nasdaqRaw);

  return finalizeQuote({
    symbol: symbol.toUpperCase(),
    price,
    change,
    changePercent,
    previousClose,
    preMarketPrice: isPremarket ? price : null,
    preMarketChangePercent: isPremarket ? changePercent : null,
    sessionChangePercent: isPremarket || isAfterHours ? secondaryPercent : changePercent,
    volume,
    shortName: data?.data?.companyName ?? symbol,
    source: "Nasdaq",
    asOf: nasdaqAsOf,
    isDelayed: primary.isRealTime === false,
    multiSourceAgree: false,
    fallbackOnly: true,
    providerTimestamps: {
      nasdaq: {
        iso: nasdaqAsOf,
        rawField: "lastTradeTimestamp",
        rawValue: nasdaqRaw,
      },
    },
  });
}

async function fetchNasdaqQuoteWithFallback(
  symbol: string,
  timeoutMs = 15_000,
  assetClasses: Array<"stocks" | "etf"> = ["stocks", "etf"],
): Promise<YahooQuote | null> {
  for (const assetClass of assetClasses) {
    const quote = await fetchNasdaqQuote(symbol, assetClass, timeoutMs);
    if (quote) {
      return quote;
    }
  }
  return null;
}

async function fetchNasdaqQuotes(symbols: string[]): Promise<Map<string, YahooQuote>> {
  const map = new Map<string, YahooQuote>();
  await Promise.all(
    symbols.map(async (symbol) => {
      const quote = await fetchNasdaqQuoteWithFallback(symbol);
      if (quote) {
        map.set(symbol.toUpperCase(), quote);
      }
    }),
  );
  return map;
}

function buildFinvizQuoteIndex(
  snapshot: FinvizSnapshotContext,
): Map<string, YahooQuote> {
  const map = new Map<string, YahooQuote>();

  const ingest = (items: SnapshotStock[], listName: string) => {
    for (const item of items) {
      const symbol = item.symbol.toUpperCase();
      if (item.changePercent == null && item.price == null) {
        continue;
      }

      const existing = map.get(symbol);
      const price = item.price ?? existing?.price ?? null;
      const changePercent = item.changePercent ?? existing?.changePercent ?? null;
      let change = existing?.change ?? null;
      if (price != null && changePercent != null) {
        change = Number(((price * changePercent) / 100).toFixed(4));
      }

      map.set(symbol, finalizeQuote({
        symbol,
        price,
        change,
        changePercent,
        previousClose: null,
        preMarketPrice: null,
        preMarketChangePercent: null,
        sessionChangePercent: changePercent,
        volume: item.volume ?? existing?.volume ?? null,
        shortName: item.name ?? existing?.shortName ?? symbol,
        source: existing?.source
          ? `${existing.source} + Finviz ${listName}`
          : `Finviz ${listName}`,
        asOf: null,
        isDelayed: true,
        multiSourceAgree: false,
        fallbackOnly: true,
      }));
    }
  };

  ingest(snapshot.majorNews, "major news");
  ingest(snapshot.topGainers, "top gainers");
  ingest(snapshot.topLosers, "top losers");
  ingest(snapshot.unusualVolume, "unusual volume");

  return map;
}

function finvizSnapshotFromHomepage(
  data?: FinvizHomepageData | null,
): FinvizSnapshotContext | null {
  if (!data) {
    return null;
  }

  return {
    topGainers: data.topGainers,
    topLosers: data.topLosers,
    unusualVolume: data.unusualVolume,
    majorNews: data.majorNews,
  };
}

/**
 * Price and changePercent come from the preferred source and are not
 * recomputed when the other source has a different previous close.
 * Preference is Finnhub or Alpha Vantage, then Nasdaq, then any source
 * other than Finviz. previousClose follows that same source, then the
 * other source if the preferred one has none. During premarket, the live
 * print and its change replace both. The losing source is kept as an
 * alternate baseline so a later check can compare the two closes.
 */
function mergeQuote(
  primary: YahooQuote | undefined,
  fallback: YahooQuote | undefined,
): YahooQuote | undefined {
  if (!primary && !fallback) {
    return undefined;
  }
  if (!primary) {
    return stampQuoteSourceQuality(fallback!);
  }
  if (!fallback) {
    return stampQuoteSourceQuality(primary);
  }

  const sourceQuality = resolveSourceQuality(primary, fallback);

  const preferPrimary =
    isPrimaryApiSource(primary.source) ||
    (isNasdaqSource(primary.source) && !isPrimaryApiSource(fallback.source)) ||
    (!isFinvizSource(primary.source) && isFinvizSource(fallback.source));

  const chosen = preferPrimary ? primary : fallback;
  const other = preferPrimary ? fallback : primary;

  const premarketHolder =
    chosen.preMarketPrice != null && chosen.preMarketPrice > 0
      ? chosen
      : other.preMarketPrice != null && other.preMarketPrice > 0
        ? other
        : null;
  const sessionChangePercent =
    chosen.sessionChangePercent ?? other.sessionChangePercent ?? null;
  const usePremarket =
    detectMarketSession() === "premarket" && premarketHolder != null;

  let price = usePremarket ? premarketHolder.preMarketPrice : (chosen.price ?? other.price);
  let changePercent = usePremarket
    ? (premarketHolder.preMarketChangePercent ?? premarketHolder.changePercent)
    : (chosen.changePercent ?? other.changePercent);
  const previousClose =
    (usePremarket ? premarketHolder.previousClose : null) ??
    chosen.previousClose ??
    other.previousClose ??
    null;

  let change = usePremarket
    ? premarketHolder.change
    : (chosen.change ?? other.change ?? null);
  if (price != null && previousClose != null) {
    change = Number((price - previousClose).toFixed(4));
  }

  const providerTimestamps = mergeProviderTimestamps(
    primary.providerTimestamps,
    fallback.providerTimestamps,
  );

  const otherLive = usePremarket && other.preMarketPrice != null && other.preMarketPrice > 0;
  const alternate = baselineFromPrint({
    source: other.source ?? null,
    price: otherLive ? other.preMarketPrice : other.price,
    changePercent: otherLive
      ? (other.preMarketChangePercent ?? other.changePercent)
      : other.changePercent,
    previousClose: other.previousClose ?? null,
  });

  const merged = stampQuoteSourceQuality(
    finalizeQuote({
      symbol: chosen.symbol,
      price,
      change,
      changePercent,
      previousClose,
      preMarketPrice: premarketHolder?.preMarketPrice ?? null,
      preMarketChangePercent: premarketHolder?.preMarketChangePercent ?? null,
      sessionChangePercent,
      volume: chosen.volume ?? other.volume,
      shortName: chosen.shortName ?? other.shortName,
      source: sourceQuality.source,
      asOf: (usePremarket ? premarketHolder.asOf : null) ?? chosen.asOf ?? other.asOf ?? null,
      isDelayed: chosen.isDelayed ?? other.isDelayed ?? false,
      multiSourceAgree: sourceQuality.multiSourceAgree,
      fallbackOnly: sourceQuality.fallbackOnly,
      sourceQuality: sourceQuality.sourceQuality,
      providerTimestamps,
    }),
  );
  rememberAlternateBaseline(merged, alternate);
  rememberSourceClose(merged, chosen.source, chosen.previousClose);
  rememberSourceClose(merged, other.source, other.previousClose);
  if (usePremarket && premarketHolder?.previousClose != null) {
    rememberSourceClose(merged, premarketHolder.source ?? "nasdaq", premarketHolder.previousClose);
  }
  return merged;
}

async function fillPremarketQuotes(
  quotes: Map<string, YahooQuote>,
  symbols: string[],
  batch: PremarketQuoteBatch | undefined,
): Promise<PremarketQuoteBatch | null> {
  if (detectMarketSession() !== "premarket") {
    return null;
  }

  const missing = symbols.filter((symbol) => quotes.get(symbol)?.preMarketPrice == null);
  const overlay = await coverPremarketSymbols(missing, batch);
  if (!overlay) {
    return null;
  }

  for (const [symbol, nasdaqQuote] of overlay.quotes) {
    if (quotes.get(symbol)?.preMarketPrice != null) {
      continue;
    }
    const existing = quotes.get(symbol);
    quotes.set(
      symbol,
      existing ? (mergeQuote(existing, nasdaqQuote) ?? nasdaqQuote) : nasdaqQuote,
    );
  }

  const unresolved = missing.filter((symbol) => !overlay.quotes.has(symbol));
  logger.info("[quotes] stage", {
    stage: "premarket_overlay",
    durationMs: overlay.durationMs,
    symbols: missing.length,
    resolved: missing.length - unresolved.length,
    priorSession: unresolved.length,
    cacheHits: overlay.cacheHits,
    cacheMisses: overlay.cacheMisses,
  });
  return overlay;
}

async function corroborateWithNasdaq(
  quotes: Map<string, YahooQuote>,
  symbols: string[],
): Promise<void> {
  const started = Date.now();
  let fetched = 0;
  for (const symbol of symbols) {
    const existing = quotes.get(symbol);
    if (!existing?.price || existing.multiSourceAgree) {
      continue;
    }

    if (isNasdaqSource(existing.source) || isFinvizSource(existing.source)) {
      continue;
    }

    if (detectMarketSession() === "premarket" && existing.preMarketPrice != null) {
      continue;
    }

    const callStarted = Date.now();
    const nasdaqQuote = await fetchNasdaqQuoteWithFallback(symbol);
    fetched += 1;
    logger.info("[quotes] nasdaq corroboration", {
      symbol,
      durationMs: Date.now() - callStarted,
      found: Boolean(nasdaqQuote?.price),
    });
    if (!nasdaqQuote) {
      continue;
    }

    const merged = mergeQuote(existing, nasdaqQuote);
    if (merged) {
      quotes.set(symbol, merged);
    }
  }
  logger.info("[quotes] stage", {
    stage: "nasdaq_corroboration",
    durationMs: Date.now() - started,
    symbols: symbols.length,
    fetched,
  });
}

async function resolveSymbolQuote(
  symbol: string,
  finvizQuote: YahooQuote | undefined,
  providersAttempted: Set<string>,
): Promise<YahooQuote | null> {
  const upper = symbol.toUpperCase();
  let quote: YahooQuote | null = null;

  if (isFinnhubEnabled()) {
    providersAttempted.add("Finnhub");
    quote = await fetchFinnhubQuote(upper);
  }

  if (!quote?.price && isAlphaVantageEnabled()) {
    providersAttempted.add("Alpha Vantage");
    quote = await fetchAlphaVantageQuote(upper);
  }

  if (!quote?.price) {
    providersAttempted.add("Nasdaq");
    quote = await fetchNasdaqQuoteWithFallback(upper);
  }

  if (!quote?.price && !isYahooRateLimited()) {
    providersAttempted.add("Yahoo Finance");
    quote = await fetchYahooSparkQuote(upper);
  } else if (isYahooRateLimited()) {
    providersAttempted.add("Yahoo Finance (skipped — rate-limited)");
  }

  if (!quote?.price && finvizQuote) {
    providersAttempted.add("Finviz");
    quote = finvizQuote;
  }

  if (!quote) {
    return null;
  }

  if (!isNasdaqSource(quote.source) && !isFinvizSource(quote.source)) {
    const nasdaqQuote = await fetchNasdaqQuoteWithFallback(upper);
    if (nasdaqQuote) {
      quote = mergeQuote(quote, nasdaqQuote) ?? quote;
    }
  }

  return quote;
}

export interface FetchQuotesOptions {
  finvizSnapshot?: FinvizSnapshotContext | FinvizHomepageData | null;
  /** Stop starting new upstream calls at this timestamp. */
  deadlineAt?: number;
  /** Max in-flight per-symbol calls. Unset keeps the existing unbounded batches. */
  concurrency?: number;
  perCallTimeoutMs?: number;
  /** Skip the sequential Nasdaq corroboration pass. */
  skipCorroboration?: boolean;
  /** Shared premarket read. Callers that already called getPremarketQuotes pass it through. */
  premarketBatch?: PremarketQuoteBatch;
  /** Rank from Finnhub or Finviz only. Do not call Nasdaq for the whole list. */
  skipPremarket?: boolean;
}

async function coverPremarketSymbols(
  missing: string[],
  batch: PremarketQuoteBatch | undefined,
): Promise<PremarketQuoteBatch | null> {
  if (!batch) {
    return missing.length === 0 ? null : getPremarketQuotes(missing);
  }
  const covered = new Set(batch.requested);
  const extras = missing.filter((symbol) => !covered.has(symbol));
  if (extras.length === 0) {
    return {
      quotes: batch.quotes,
      requested: batch.requested,
      cacheHits: batch.requested.length,
      cacheMisses: 0,
      missing: batch.missing,
      durationMs: 0,
      p50Ms: null,
      maxMs: null,
      timeouts: 0,
      latencies: [],
    };
  }
  const more = await getPremarketQuotes(extras);
  const quotes = new Map(batch.quotes);
  for (const [symbol, quote] of more.quotes) {
    quotes.set(symbol, quote);
  }
  const latencies = [...batch.latencies, ...more.latencies].sort((left, right) => left - right);
  const mid = latencies.length === 0 ? 0 : (latencies.length - 1) / 2;
  return {
    quotes,
    requested: [...batch.requested, ...more.requested],
    cacheHits: batch.cacheHits + more.cacheHits,
    cacheMisses: batch.cacheMisses + more.cacheMisses,
    missing: [...new Set([...batch.missing, ...more.missing])],
    durationMs: batch.durationMs + more.durationMs,
    p50Ms:
      latencies.length === 0
        ? null
        : Math.round(((latencies[Math.floor(mid)] ?? 0) + (latencies[Math.ceil(mid)] ?? 0)) / 2),
    maxMs: latencies.length === 0 ? null : (latencies[latencies.length - 1] ?? null),
    timeouts: batch.timeouts + more.timeouts,
    latencies,
  };
}

function quoteTimeout(options?: FetchQuotesOptions): number {
  const cap = options?.perCallTimeoutMs ?? 15_000;
  if (options?.deadlineAt == null) {
    return cap;
  }
  return Math.min(cap, options.deadlineAt - Date.now());
}

function quoteBudgetExhausted(options?: FetchQuotesOptions): boolean {
  return options?.deadlineAt != null && Date.now() >= options.deadlineAt;
}

export async function fetchQuotes(
  symbols: string[],
  options?: FetchQuotesOptions,
): Promise<{
  quotes: Map<string, YahooQuote>;
  warnings: string[];
  coverage: {
    requested: number;
    resolved: number;
    unresolved: string[];
  };
  diagnostics: {
    yahooBatchResolved: number;
    yahooBatchRequested: number;
    yahooSkipped: boolean;
    providersAttempted: string[];
    rateLimitedSources: Array<{ source: string; until: string }>;
    bySourceQuality: Partial<Record<SourceQuality, number>>;
  };
  stages: Array<{
    stage: string;
    durationMs: number;
    cacheHits?: number;
    cacheMisses?: number;
    p50Ms?: number | null;
    maxMs?: number | null;
    timeouts?: number;
  }>;
}> {
  const unique = [...new Set(symbols.map((symbol) => symbol.toUpperCase()))].sort();
  const bounded =
    options?.deadlineAt != null ||
    options?.skipCorroboration === true ||
    options?.concurrency != null;
  const cacheKey = `quotes:resolved:${unique.join(",")}:v4`;

  const compute = async () => {
    const warnings: string[] = [];
    const stages: Array<{
      stage: string;
      durationMs: number;
      cacheHits?: number;
      cacheMisses?: number;
      p50Ms?: number | null;
      maxMs?: number | null;
      timeouts?: number;
    }> = [];
    const resolved = new Map<string, YahooQuote>();
    const providersAttempted = new Set<string>();

    const finvizContext =
      options?.finvizSnapshot && "topGainers" in options.finvizSnapshot
        ? options.finvizSnapshot
        : finvizSnapshotFromHomepage(options?.finvizSnapshot as FinvizHomepageData);

    const finvizQuotes = finvizContext
      ? buildFinvizQuoteIndex(finvizContext)
      : new Map<string, YahooQuote>();

    let finnhubBatch = new Map<string, YahooQuote>();
    if (quoteBudgetExhausted(options)) {
      warnings.push("Skipped finnhub_batch after the time budget");
    } else if (isFinnhubEnabled()) {
      providersAttempted.add("Finnhub");
      const finnhubStarted = Date.now();
      if (options?.concurrency != null) {
        const skipped: string[] = [];
        const finnhubWork = mapWithConcurrency(unique, options.concurrency, async (symbol) => {
          const timeoutMs = quoteTimeout(options);
          if (timeoutMs < 200) {
            skipped.push(symbol);
            return;
          }
          const quote = await fetchFinnhubQuote(symbol, timeoutMs);
          if (quote) {
            finnhubBatch.set(symbol.toUpperCase(), quote);
          }
        });
        if (options.skipPremarket) {
          await Promise.race([
            finnhubWork,
            new Promise((resolve) => setTimeout(resolve, 1_200)),
          ]);
        } else {
          await finnhubWork;
        }
        if (skipped.length > 0) {
          warnings.push(
            `Skipped finnhub quotes after the time budget: ${skipped.join(", ")}`,
          );
        }
      } else {
        finnhubBatch = await fetchFinnhubQuotes(unique);
      }
      stages.push({ stage: "finnhub_batch", durationMs: Date.now() - finnhubStarted });
      logger.info("[quotes] stage", {
        stage: "finnhub_batch",
        durationMs: stages.at(-1)!.durationMs,
        requested: unique.length,
        resolved: finnhubBatch.size,
        concurrency: options?.concurrency ?? null,
      });
    }

    let stillMissing = unique.filter((symbol) => !finnhubBatch.has(symbol));

    let alphaBatch = new Map<string, YahooQuote>();
    if (stillMissing.length > 0 && !options?.skipPremarket && isAlphaVantageEnabled()) {
      providersAttempted.add("Alpha Vantage");
      const alphaStarted = Date.now();
      alphaBatch = await fetchAlphaVantageQuotes(stillMissing);
      logger.info("[quotes] stage", {
        stage: "alpha_vantage_batch",
        durationMs: Date.now() - alphaStarted,
        requested: stillMissing.length,
        resolved: alphaBatch.size,
      });
    }

    stillMissing = stillMissing.filter((symbol) => !alphaBatch.has(symbol));

    let nasdaqBatch = new Map<string, YahooQuote>();
    let sharedPremarket = options?.premarketBatch;
    if (stillMissing.length > 0 && quoteBudgetExhausted(options)) {
      warnings.push(
        `Skipped nasdaq_batch after the time budget: ${stillMissing.join(", ")}`,
      );
    } else if (stillMissing.length > 0 && !options?.skipPremarket && detectMarketSession() === "premarket") {
      providersAttempted.add("Nasdaq");
      const nasdaqStarted = Date.now();
      if (!sharedPremarket) {
        sharedPremarket = await getPremarketQuotes(stillMissing);
      }
      for (const symbol of stillMissing) {
        const quote = sharedPremarket.quotes.get(symbol);
        if (quote) {
          nasdaqBatch.set(symbol, quote);
        }
      }
      logger.info("[quotes] stage", {
        stage: "nasdaq_batch",
        durationMs: Date.now() - nasdaqStarted,
        requested: stillMissing.length,
        resolved: nasdaqBatch.size,
        cacheHits: sharedPremarket.cacheHits,
        cacheMisses: sharedPremarket.cacheMisses,
        source: "premarket_quotes",
      });
    } else if (stillMissing.length > 0 && !options?.skipPremarket) {
      providersAttempted.add("Nasdaq");
      const nasdaqStarted = Date.now();
      if (options?.concurrency != null) {
        const skipped: string[] = [];
        await mapWithConcurrency(stillMissing, options.concurrency, async (symbol) => {
          const timeoutMs = quoteTimeout(options);
          if (timeoutMs < 200) {
            skipped.push(symbol);
            return;
          }
          const quote = await fetchNasdaqQuoteWithFallback(symbol, timeoutMs, ["stocks"]);
          if (quote) {
            nasdaqBatch.set(symbol.toUpperCase(), quote);
          }
        });
        if (skipped.length > 0) {
          warnings.push(
            `Skipped nasdaq quotes after the time budget: ${skipped.join(", ")}`,
          );
        }
      } else {
        nasdaqBatch = await fetchNasdaqQuotes(stillMissing);
      }
      logger.info("[quotes] stage", {
        stage: "nasdaq_batch",
        durationMs: Date.now() - nasdaqStarted,
        requested: stillMissing.length,
        resolved: nasdaqBatch.size,
        concurrency: options?.concurrency ?? null,
      });
    }

    stillMissing = stillMissing.filter((symbol) => !nasdaqBatch.has(symbol));

    let yahooResult = {
      quotes: new Map<string, YahooQuote>(),
      yahooBatchResolved: 0,
      yahooBatchRequested: stillMissing.length,
      rateLimited: isYahooRateLimited(),
      warnings: [] as string[],
    };

    if (stillMissing.length > 0 && quoteBudgetExhausted(options)) {
      warnings.push(
        `Skipped yahoo_spark_batch after the time budget: ${stillMissing.join(", ")}`,
      );
    } else if (stillMissing.length > 0 && !options?.skipPremarket) {
      if (isYahooRateLimited()) {
        providersAttempted.add("Yahoo Finance (skipped — rate-limited)");
        yahooResult.warnings.push(
          "Yahoo Finance skipped (rate-limited for 30 minutes after HTTP 429)",
        );
      } else {
        providersAttempted.add("Yahoo Finance");
        const yahooStarted = Date.now();
        const yahooWork = fetchYahooSparkQuotes(stillMissing).catch((error: unknown) => {
          logger.warn("[quotes] yahoo spark failed", { error: String(error) });
          return {
            quotes: new Map<string, YahooQuote>(),
            yahooBatchResolved: 0,
            yahooBatchRequested: stillMissing.length,
            rateLimited: false,
            warnings: [error instanceof Error ? error.message : String(error)],
          };
        });
        if (options?.perCallTimeoutMs != null) {
          const timeoutMs = Math.max(quoteTimeout(options), 0);
          const raced = await Promise.race([
            yahooWork,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
          ]);
          if (raced) {
            yahooResult = raced;
          } else {
            warnings.push("Yahoo Finance spark timed out");
          }
        } else {
          yahooResult = await yahooWork;
        }
        logger.info("[quotes] stage", {
          stage: "yahoo_spark_batch",
          durationMs: Date.now() - yahooStarted,
          requested: stillMissing.length,
          resolved: yahooResult.quotes.size,
          rateLimited: yahooResult.rateLimited,
        });
      }
      warnings.push(...yahooResult.warnings);
    }

    for (const symbol of unique) {
      const chainQuote =
        finnhubBatch.get(symbol) ??
        alphaBatch.get(symbol) ??
        nasdaqBatch.get(symbol) ??
        yahooResult.quotes.get(symbol);

      const merged = mergeQuote(chainQuote, finvizQuotes.get(symbol));
      if (merged) {
        resolved.set(symbol, merged);
      }
    }

    const unresolvedAfterBatch = unique.filter((symbol) => {
      const quote = resolved.get(symbol);
      return !quote || quote.price == null;
    });

    if (unresolvedAfterBatch.length > 0 && quoteBudgetExhausted(options)) {
      warnings.push(
        `Skipped individual_fallback after the time budget: ${unresolvedAfterBatch.join(", ")}`,
      );
    } else if (unresolvedAfterBatch.length > 0 && !options?.skipPremarket) {
      logger.info("Resolving remaining quotes individually", {
        symbols: unresolvedAfterBatch,
      });
      const individualStarted = Date.now();

      if (options?.concurrency != null) {
        const skipped: string[] = [];
        await mapWithConcurrency(
          unresolvedAfterBatch,
          options.concurrency,
          async (symbol) => {
            const timeoutMs = quoteTimeout(options);
            if (timeoutMs < 200) {
              skipped.push(symbol);
              return;
            }
            const quote = await fetchFinnhubQuote(symbol, timeoutMs);
            if (quote?.price) {
              resolved.set(symbol, quote);
              return;
            }
            const finvizQuote = finvizQuotes.get(symbol);
            if (finvizQuote?.price) {
              resolved.set(symbol, finvizQuote);
            }
          },
        );
        if (skipped.length > 0) {
          warnings.push(
            `Skipped individual quotes after the time budget: ${skipped.join(", ")}`,
          );
        }
      } else {
        for (const symbol of unresolvedAfterBatch) {
          const quote = await resolveSymbolQuote(
            symbol,
            finvizQuotes.get(symbol),
            providersAttempted,
          );
          if (quote) {
            resolved.set(symbol, quote);
          }
          if (unresolvedAfterBatch.indexOf(symbol) < unresolvedAfterBatch.length - 1) {
            await delay(QUOTE_RETRY_DELAY_MS);
          }
        }
      }
      logger.info("[quotes] stage", {
        stage: "individual_fallback",
        durationMs: Date.now() - individualStarted,
        requested: unresolvedAfterBatch.length,
      });
    }

    if (!options?.skipPremarket) {
      const overlay = await fillPremarketQuotes(resolved, unique, sharedPremarket);
      stages.push({
        stage: "premarket_overlay",
        durationMs: overlay?.durationMs ?? 0,
        cacheHits: overlay?.cacheHits ?? 0,
        cacheMisses: overlay?.cacheMisses ?? 0,
        p50Ms: overlay?.p50Ms ?? null,
        maxMs: overlay?.maxMs ?? null,
        timeouts: overlay?.timeouts ?? 0,
      });
    }

    if (options?.skipCorroboration || quoteBudgetExhausted(options)) {
      stages.push({ stage: "nasdaq_corroboration", durationMs: 0 });
      logger.info("[quotes] stage", {
        stage: "nasdaq_corroboration",
        durationMs: 0,
        skipped: true,
        reason: options?.skipCorroboration ? "skipped" : "time_budget",
        symbols: unique.length,
      });
      if (quoteBudgetExhausted(options) && !options?.skipCorroboration) {
        warnings.push("Skipped nasdaq_corroboration after the time budget");
      }
    } else {
      await corroborateWithNasdaq(resolved, unique);
    }

    for (const symbol of unique) {
      const quote = resolved.get(symbol);
      if (!quote) {
        const finvizOnly = finvizQuotes.get(symbol);
        if (finvizOnly) {
          providersAttempted.add("Finviz");
          resolved.set(symbol, stampQuoteSourceQuality(finvizOnly));
        }
      } else if (quote.price == null) {
        const finvizOnly = finvizQuotes.get(symbol);
        if (finvizOnly) {
          providersAttempted.add("Finviz");
          resolved.set(
            symbol,
            mergeQuote(finvizOnly, quote) ?? stampQuoteSourceQuality(finvizOnly),
          );
        }
      }
      const current = resolved.get(symbol);
      const listVolume = finvizQuotes.get(symbol)?.volume ?? null;
      if (
        current &&
        (current.volume == null || current.volume <= 0) &&
        listVolume != null &&
        listVolume > 0
      ) {
        current.volume = listVolume;
      }
    }

    const unresolved = unique.filter((symbol) => {
      const quote = resolved.get(symbol);
      return !quote || quote.price == null;
    });

    if (unresolved.length > 0) {
      warnings.push(`Could not resolve live quotes for: ${unresolved.join(", ")}`);
    }

    const rateLimitedSources = getRateLimitedSources();

    return {
      quotes: resolved,
      warnings,
      coverage: {
        requested: unique.length,
        resolved: unique.length - unresolved.length,
        unresolved,
      },
      diagnostics: {
        yahooBatchResolved: yahooResult.yahooBatchResolved,
        yahooBatchRequested: yahooResult.yahooBatchRequested,
        yahooSkipped: isYahooRateLimited(),
        providersAttempted: [...providersAttempted],
        rateLimitedSources,
        bySourceQuality: countBySourceQuality(resolved.values()),
      },
      stages,
    };
  };

  if (bounded) {
    return compute();
  }

  return getCached(cacheKey, CACHE_TTL.MARKET_DATA_MS, compute);
}

export function snapshotContextFromHomepage(
  data?: FinvizHomepageData | null,
): FinvizSnapshotContext | null {
  return finvizSnapshotFromHomepage(data);
}
