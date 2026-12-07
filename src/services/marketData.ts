import {
  computeAggregateDataFreshness,
  computeDataFreshness,
} from "../utils/dataFreshness.js";
import {
  capConfidenceForStaleSession,
  PRIOR_SESSION_CONFIDENCE_WARNING,
  quoteSession,
} from "../utils/sessionQuote.js";
import { detectMarketSession } from "../utils/marketSession.js";
import {
  computeWatchlistConfidence,
  countBySourceQuality,
} from "../utils/quoteConfidence.js";
import { CACHE_TTL, DEGRADED_CACHE_TTL_MS, getCached } from "./cache.js";
import { getPremarketQuotes } from "./premarketQuotes.js";
import { fetchFinnhubAverageVolume, isFinnhubEnabled } from "./finnhub.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import {
  fetchFinvizEarnings,
  fetchFinvizHomepage,
  fetchFinvizScreenerLists,
  safeFetchFinvizHomepage,
} from "./finviz.js";
import { flagStaleFutures } from "../utils/futuresStale.js";
import {
  applyPremarketFilters,
  fetchMarketWatchPremarket,
  premarketSourceIsValid,
} from "./marketwatch.js";
import {
  buildPortfolioNotes,
  buildSectorNotes,
  buildSuggestedQuestions,
  biasLabelWithConfidence,
  computeMarketBias,
  computeSemiconductorStrength,
  reviewPosition,
  scoreWatchlistSymbol,
  symbolUsesSemiconductorContext,
  neutralSemiconductorStrength,
  toSemiconductorStrengthResponse,
} from "./scoring.js";
import {
  fetchYahooFutures,
  fetchYahooNewsHeadline,
} from "./yahoo.js";
import { fetchQuotes } from "./quotes.js";
import {
  emptyBreadth,
  emptyFutures,
  SEMICONDUCTOR_SYMBOLS,
  type DailyBriefingResponse,
  type EarningsCalendarResponse,
  type EarningsEntry,
  type FinvizSnapshotResponse,
  type FuturesResponse,
  type MarketBreadthResponse,
  type NewsItem,
  type PositionReviewResponse,
  type MoverStock,
  type PremarketMoversResponse,
  type SemiconductorStrengthResponse,
  type YahooQuote,
  type WatchlistSignalsResponse,
} from "../types/market.js";
import { enrichHeadline } from "../utils/newsAnalysis.js";
import { logger } from "../utils/logger.js";
import type { FinvizHomepageData } from "../types/market.js";

import type { SemiconductorStrength } from "./scoring.js";

function semiResultToStrength(
  semiResult: SemiconductorStrengthResponse,
): SemiconductorStrength {
  return {
    strength:
      semiResult.sectorScore >= 7
        ? "strong"
        : semiResult.sectorScore <= 4
          ? "weak"
          : "mixed",
    positiveCount: semiResult.leaders.length,
    totalChecked: semiResult.symbols.filter((item) => item.changePercent != null).length,
    leaderSymbols: semiResult.leaders,
    laggardSymbols: semiResult.laggards,
    leaders: semiResult.symbols
      .filter((item) => (item.changePercent ?? 0) > 0)
      .map((item) => `${item.symbol} +${item.changePercent!.toFixed(2)}%`),
    laggards: semiResult.symbols
      .filter((item) => (item.changePercent ?? 0) < 0)
      .map((item) => `${item.symbol} ${item.changePercent!.toFixed(2)}%`),
    sectorScore: semiResult.sectorScore,
    bias: semiResult.bias,
    confidence: semiResult.confidence,
    symbolDetails: semiResult.symbols,
    sessionLabel: semiResult.sessionLabel ?? quoteSession(detectMarketSession()),
    asOf: semiResult.asOf ?? null,
    usingPriorSession: semiResult.sessionLabel === "prior-session close",
  };
}

function buildBriefingNews(finviz: FinvizHomepageData | null): NewsItem[] {
  const news: NewsItem[] = [];

  if (finviz?.marketSummaryHeadline) {
    const enriched = enrichHeadline(finviz.marketSummaryHeadline, {
      finvizSentiment:
        finviz.marketSummarySentiment === "negative"
          ? "bad"
          : finviz.marketSummarySentiment === "positive"
            ? "good"
            : undefined,
      source: "Finviz market summary",
    });
    news.push({
      headline: enriched.headline,
      impact: enriched.impact,
      sentiment: enriched.sentiment,
      source: enriched.source,
    });
  }

  for (const headline of finviz?.headlines ?? []) {
    news.push({
      headline: headline.headline ?? headline.title,
      impact: headline.impact ?? "low",
      sentiment: headline.sentiment ?? "neutral",
      source: headline.source ?? "Finviz",
      url: headline.url,
      time: headline.time,
    });
  }

  return news
    .sort((a, b) => {
      const impactRank = { high: 0, medium: 1, low: 2 };
      return impactRank[a.impact] - impactRank[b.impact];
    })
    .slice(0, 12);
}

export async function getSemiconductorStrength(): Promise<SemiconductorStrengthResponse> {
  return getCached("tool:semiconductor", CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    const finviz = await safeFetchFinvizHomepage();
    if (finviz.warning) {
      warnings.push(finviz.warning);
    }

    const finvizSnapshot = finviz.data ?? null;
    const quoteResult = await fetchQuotes([...SEMICONDUCTOR_SYMBOLS], {
      finvizSnapshot,
    });
    warnings.push(...quoteResult.warnings);

    const strength = computeSemiconductorStrength(
      quoteResult.quotes,
      finviz.data?.majorNews ?? [],
    );

    const sources = new Set<string>();
    for (const quote of quoteResult.quotes.values()) {
      if (quote.source) {
        sources.add(quote.source);
      }
    }
    if (sources.size === 0 && (finviz.data?.majorNews.length ?? 0) > 0) {
      sources.add("Finviz major news");
    }

    return toSemiconductorStrengthResponse(
      strength,
      sources.size > 0 ? [...sources].join(" + ") : "Finviz",
      warnings,
    );
  }, {
    ttlForValue: (value) =>
      value.sessionLabel === "prior-session close"
        ? DEGRADED_CACHE_TTL_MS
        : CACHE_TTL.MARKET_DATA_MS,
  });
}

function mergeFutures(
  primary: FuturesResponse["futures"],
  fallback: FuturesResponse["futures"],
): FuturesResponse["futures"] {
  const merged = { ...primary };
  for (const key of Object.keys(merged) as Array<keyof FuturesResponse["futures"]>) {
    const current = merged[key];
    const alt = fallback[key];
    if (current?.last == null && alt?.last != null) {
      merged[key] = alt;
    }
  }
  return merged;
}

function hasAnyFuturesData(futures: FuturesResponse["futures"]): boolean {
  return Object.values(futures).some((quote) => quote.last != null);
}

export async function getFutures(): Promise<FuturesResponse> {
  return getCached("tool:futures:v2", CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    let source = "Finviz";
    let futures = emptyFutures();

    const finviz = await safeFetchFinvizHomepage();
    if (finviz.warning) {
      warnings.push(finviz.warning);
    }
    if (finviz.data) {
      futures = finviz.data.futures;
    }

    if (!hasAnyFuturesData(futures)) {
      const yahoo = await fetchYahooFutures();
      futures = mergeFutures(futures, yahoo.futures);
      warnings.push(...yahoo.warnings);
      source = finviz.data ? "Finviz + Yahoo Finance" : "Yahoo Finance";
    }

    if (!hasAnyFuturesData(futures)) {
      warnings.push("Futures data may be delayed or unavailable from all sources");
    } else {
      warnings.push("Quotes may be delayed; verify before trading decisions");
    }

    warnings.push(...flagStaleFutures(futures));

    return {
      timestamp: new Date().toISOString(),
      source,
      warnings,
      futures,
    };
  });
}

function premarketFromSections(
  sections: {
    leaders: PremarketMoversResponse["leaders"];
    laggards: PremarketMoversResponse["laggards"];
    mostActive: PremarketMoversResponse["mostActive"];
  },
  limit: number,
  source: string,
  warnings: string[],
  sessionLabel: "premarket" | "regular",
): PremarketMoversResponse | null {
  if (!premarketSourceIsValid(sections)) {
    return null;
  }
  const filtered = applyPremarketFilters(sections, limit);
  if (filtered.dropped > 0) {
    const reasons = filtered.dropReasons;
    warnings.push(
      `Dropped ${filtered.dropped} ${sessionLabel} rows (price ${reasons.price}, volume ${reasons.volume}, extreme-move ${reasons.extremeMove}).`,
    );
  }
  if (
    filtered.leaders.length === 0 ||
    filtered.laggards.length === 0 ||
    filtered.mostActive.length === 0
  ) {
    return null;
  }
  return {
    timestamp: new Date().toISOString(),
    source,
    sessionLabel,
    warnings,
    leaders: filtered.leaders,
    laggards: filtered.laggards,
    mostActive: filtered.mostActive,
  };
}

function emptyMovers(
  source: string,
  warnings: string[],
  sessionLabel: "premarket" | "regular",
): PremarketMoversResponse {
  return {
    timestamp: new Date().toISOString(),
    source,
    sessionLabel,
    warnings,
    leaders: [],
    laggards: [],
    mostActive: [],
  };
}

async function regularSessionMovers(limit: number): Promise<PremarketMoversResponse> {
  const screener = await fetchFinvizScreenerLists();
  const warnings = [...screener.warnings];
  const fromScreener = premarketFromSections(
    screener,
    limit,
    "Finviz screener",
    warnings,
    "regular",
  );
  if (fromScreener) {
    return fromScreener;
  }
  warnings.push(
    "Regular-session movers unavailable from the Finviz screener. Returning empty lists instead of unreliable data.",
  );
  return emptyMovers("unavailable", warnings, "regular");
}

function quoteToMover(row: MoverStock, quote: YahooQuote | undefined): MoverStock | null {
  if (quote?.preMarketPrice == null || quote.preMarketChangePercent == null) {
    return null;
  }
  return {
    symbol: row.symbol.toUpperCase(),
    name: quote.shortName ?? row.name,
    price: quote.preMarketPrice,
    volume: quote.volume,
    change: quote.change,
    changePercent: quote.preMarketChangePercent,
  };
}

async function moversFromPremarketQuotes(
  limit: number,
  warnings: string[],
): Promise<PremarketMoversResponse | null> {
  const screener = await fetchFinvizScreenerLists();
  warnings.push(...screener.warnings);
  const symbols = [
    ...new Set(
      [...screener.leaders, ...screener.laggards, ...screener.mostActive].map((row) =>
        row.symbol.toUpperCase(),
      ),
    ),
  ];
  logger.info("[premarket] screener symbols", {
    leaders: screener.leaders.length,
    laggards: screener.laggards.length,
    mostActive: screener.mostActive.length,
  });
  if (symbols.length === 0) {
    warnings.push("Finviz screener returned no symbols to price in the premarket.");
    return null;
  }

  const batch = await getPremarketQuotes(symbols);
  const fill = (rows: MoverStock[]): MoverStock[] =>
    rows.flatMap((row) => {
      const mover = quoteToMover(row, batch.quotes.get(row.symbol.toUpperCase()));
      return mover ? [mover] : [];
    });
  const sections = {
    leaders: fill(screener.leaders),
    laggards: fill(screener.laggards),
    mostActive: fill(screener.mostActive),
  };
  logger.info("[premarket] quote helper lists", {
    requested: symbols.length,
    resolved: batch.quotes.size,
    leaders: sections.leaders.length,
    laggards: sections.laggards.length,
    mostActive: sections.mostActive.length,
  });
  const built = premarketFromSections(
    sections,
    limit,
    "Nasdaq premarket quotes",
    warnings,
    "premarket",
  );
  if (!built) {
    warnings.push(
      `Premarket quote helper priced ${batch.quotes.size} of ${symbols.length} Finviz screener symbols, but the lists still failed validation (need 5 priced rows in each list).`,
    );
  }
  return built;
}

async function premarketSessionMovers(limit: number): Promise<PremarketMoversResponse> {
  const warnings: string[] = [];
  const marketWatch = await fetchMarketWatchPremarket(limit);
  logger.info("[premarket] marketwatch raw", {
    leaders: marketWatch.leaders.length,
    laggards: marketWatch.laggards.length,
    mostActive: marketWatch.mostActive.length,
    warning: marketWatch.warning ?? null,
  });

  if (marketWatch.warning) {
    warnings.push(marketWatch.warning);
  }

  const fromMarketWatch = premarketFromSections(
    marketWatch,
    limit,
    "MarketWatch",
    warnings,
    "premarket",
  );
  if (fromMarketWatch) {
    return fromMarketWatch;
  }

  warnings.push(
    `MarketWatch premarket validation failed (raw leaders ${marketWatch.leaders.length}, laggards ${marketWatch.laggards.length}, most active ${marketWatch.mostActive.length}).`,
  );

  const fromQuotes = await moversFromPremarketQuotes(limit, warnings);
  if (fromQuotes) {
    return fromQuotes;
  }

  return emptyMovers("unavailable", warnings, "premarket");
}

/**
 * Mover rows from MarketWatch and the Finviz screener do not carry average
 * daily volume. Finnhub /stock/metric is one small JSON call and fills the
 * first 20 symbols when FINNHUB_API_KEY is set (3-month average, in shares).
 * The Finviz quote pages already used for volatility are not reused here:
 * they are not cached, and a page per mover would blow this tool's budget.
 * Without a Finnhub key, avgDailyVolume stays null.
 */
async function fillAverageDailyVolume(
  response: PremarketMoversResponse,
): Promise<PremarketMoversResponse> {
  if (!isFinnhubEnabled()) {
    return response;
  }
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const row of [...response.leaders, ...response.laggards, ...response.mostActive]) {
    if (symbols.length >= 20) {
      break;
    }
    if (row.avgDailyVolume != null || seen.has(row.symbol)) {
      continue;
    }
    seen.add(row.symbol);
    symbols.push(row.symbol);
  }
  const volumes = new Map<string, number>();
  const deadline = Date.now() + 1_500;
  await mapWithConcurrency(symbols, 5, async (symbol) => {
    if (Date.now() >= deadline) {
      return;
    }
    const volume = await fetchFinnhubAverageVolume(symbol, 800);
    if (volume != null) {
      volumes.set(symbol, volume);
    }
  });
  const apply = (rows: MoverStock[]): MoverStock[] =>
    rows.map((row) => {
      if (row.avgDailyVolume != null) {
        return row;
      }
      const volume = volumes.get(row.symbol);
      return volume == null ? row : { ...row, avgDailyVolume: volume };
    });
  return {
    ...response,
    leaders: apply(response.leaders),
    laggards: apply(response.laggards),
    mostActive: apply(response.mostActive),
  };
}

export async function getPremarketMovers(limit = 20): Promise<PremarketMoversResponse> {
  const session = detectMarketSession();
  const sessionLabel = session === "premarket" ? "premarket" : "regular";
  return getCached(
    `tool:premarket:v5:${sessionLabel}:${limit}`,
    CACHE_TTL.MARKET_DATA_MS,
    async () =>
      fillAverageDailyVolume(
        sessionLabel === "premarket"
          ? await premarketSessionMovers(limit)
          : await regularSessionMovers(limit),
      ),
    {
      ttlForValue: (value) =>
        value.leaders.length === 0 || value.laggards.length === 0 || value.mostActive.length === 0
          ? DEGRADED_CACHE_TTL_MS
          : CACHE_TTL.MARKET_DATA_MS,
    },
  );
}

export async function getMarketBreadth(): Promise<MarketBreadthResponse> {
  return getCached("tool:breadth", CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    const finviz = await safeFetchFinvizHomepage();

    if (finviz.warning) {
      warnings.push(finviz.warning);
    }

    const breadth = finviz.data?.breadth ?? emptyBreadth();
    if (breadth.advancingPercent == null) {
      warnings.push("Market breadth data incomplete from Finviz");
    }

    return {
      timestamp: new Date().toISOString(),
      source: "Finviz",
      warnings,
      breadth,
    };
  });
}

export async function getFinvizSnapshot(): Promise<FinvizSnapshotResponse> {
  return getCached("tool:snapshot", CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    const finviz = await safeFetchFinvizHomepage();

    if (finviz.warning) {
      warnings.push(finviz.warning);
    }

    if (!finviz.data) {
      warnings.push("Finviz snapshot unavailable");
      return {
        timestamp: new Date().toISOString(),
        source: "Finviz",
        warnings,
        topGainers: [],
        topLosers: [],
        newHighs: [],
        unusualVolume: [],
        majorNews: [],
        headlines: [],
        breadth: emptyBreadth(),
        futures: emptyFutures(),
      };
    }

    return {
      timestamp: new Date().toISOString(),
      source: "Finviz",
      warnings,
      topGainers: finviz.data.topGainers,
      topLosers: finviz.data.topLosers,
      newHighs: finviz.data.newHighs,
      unusualVolume: finviz.data.unusualVolume,
      majorNews: finviz.data.majorNews,
      headlines: finviz.data.headlines,
      breadth: finviz.data.breadth,
      futures: finviz.data.futures,
    };
  });
}

export function formatEarningsRisk(entry: EarningsEntry): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(entry.date);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = match ? months[Number(match[2]) - 1] : entry.date;
  const day = match ? String(Number(match[3])) : "";
  const when =
    entry.time === "after_close"
      ? "after close"
      : entry.time === "before_open"
        ? "before open"
        : "time unconfirmed";
  return `Earnings ${month}${day ? ` ${day}` : ""} ${when}`;
}

export async function getEarningsCalendar(days = 7): Promise<EarningsCalendarResponse> {
  return getCached(`tool:earnings:${days}`, CACHE_TTL.MARKET_DATA_MS, async () => {
    const { earnings, warnings } = await fetchFinvizEarnings(days);
    return {
      timestamp: new Date().toISOString(),
      source: "Finviz",
      warnings,
      earnings,
    };
  });
}

function finvizListsForSymbol(
  symbol: string,
  snapshot: {
    topGainers: { symbol: string }[];
    topLosers: { symbol: string }[];
    unusualVolume: { symbol: string }[];
    majorNews: { symbol: string }[];
  },
): string[] {
  const upper = symbol.toUpperCase();
  const lists: string[] = [];
  if (snapshot.topGainers.some((s) => s.symbol === upper)) lists.push("topGainers");
  if (snapshot.topLosers.some((s) => s.symbol === upper)) lists.push("topLosers");
  if (snapshot.unusualVolume.some((s) => s.symbol === upper)) lists.push("unusualVolume");
  if (snapshot.majorNews.some((s) => s.symbol === upper)) lists.push("majorNews");
  return lists;
}

export async function getWatchlistSignals(
  symbols: string[],
): Promise<WatchlistSignalsResponse> {
  return getCached(`tool:watchlist:${symbols.join(",")}`, CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    const finviz = await safeFetchFinvizHomepage();
    if (finviz.warning) {
      warnings.push(finviz.warning);
    }

    const futuresResult = await getFutures();
    const breadth = finviz.data?.breadth ?? emptyBreadth();
    const marketBias = computeMarketBias(futuresResult.futures, breadth);

    const quoteSymbols = [
      ...new Set([...symbols.map((s) => s.toUpperCase()), ...SEMICONDUCTOR_SYMBOLS]),
    ];
    const quoteResult = await fetchQuotes(quoteSymbols, {
      finvizSnapshot: finviz.data ?? null,
    });
    const quotes = quoteResult.quotes;
    warnings.push(...quoteResult.warnings);

    const focusUpper = symbols.map((symbol) => symbol.toUpperCase());
    const quoteDiagnostics = {
      yahooBatchResolved: quoteResult.diagnostics.yahooBatchResolved,
      yahooBatchRequested: quoteResult.diagnostics.yahooBatchRequested,
      yahooSkipped: quoteResult.diagnostics.yahooSkipped,
      providersAttempted: quoteResult.diagnostics.providersAttempted,
      rateLimitedSources: quoteResult.diagnostics.rateLimitedSources,
      bySourceQuality: countBySourceQuality(
        focusUpper
          .map((symbol) => quotes.get(symbol))
          .filter((quote): quote is NonNullable<typeof quote> => quote != null),
      ),
    };

    if (quoteResult.diagnostics.yahooSkipped) {
      warnings.push(
        "Yahoo Finance skipped (rate-limited for 30 minutes after HTTP 429)",
      );
    } else if (quoteResult.diagnostics.yahooBatchResolved === 0) {
      warnings.push(
        "Yahoo Finance batch returned no data; Nasdaq or Finviz fallback used",
      );
    }

    if (quoteResult.coverage.resolved === 0) {
      warnings.push("Live quote lookup failed; Finviz snapshot used where available");
    }
    const semiconductorStrength = computeSemiconductorStrength(
      quotes,
      finviz.data?.majorNews ?? [],
    );

    const snapshot = {
      topGainers: finviz.data?.topGainers ?? [],
      topLosers: finviz.data?.topLosers ?? [],
      unusualVolume: finviz.data?.unusualVolume ?? [],
      majorNews: finviz.data?.majorNews ?? [],
    };

    const signals = [];
    for (const symbol of symbols) {
      const upper = symbol.toUpperCase();
      const quote = quotes.get(upper) ?? null;
      const headline = await fetchYahooNewsHeadline(upper);
      const finvizLists = finvizListsForSymbol(upper, snapshot);

      signals.push(
        scoreWatchlistSymbol({
          symbol: upper,
          quote,
          finvizLists,
          headline,
          marketBias,
          semiconductorStrength,
          nasdaqFuturesChange: futuresResult.futures.nasdaq100.changePercent,
        }),
      );
    }

    const usingPriorSession = signals.some((signal) => signal.usingPriorSession);
    const phase = quoteSession(detectMarketSession());
    if (usingPriorSession && (phase === "premarket" || phase === "regular")) {
      warnings.push(PRIOR_SESSION_CONFIDENCE_WARNING);
    }

    return {
      timestamp: new Date().toISOString(),
      dataFreshness: computeAggregateDataFreshness(
        signals.map((signal) => signal.dataFreshness),
      ),
      confidence: capConfidenceForStaleSession(
        computeWatchlistConfidence(signals.map((signal) => signal.confidence)),
        usingPriorSession,
      ),
      quoteDiagnostics,
      warnings,
      signals,
    };
  }, {
    ttlForValue: (value) =>
      detectMarketSession() === "premarket" &&
      value.signals.some((signal) => signal.usingPriorSession)
        ? DEGRADED_CACHE_TTL_MS
        : CACHE_TTL.MARKET_DATA_MS,
  });
}

export async function getPositionReview(input: {
  symbol: string;
  costBasis?: number;
  currentValue?: number;
  portfolioContext?: string;
}): Promise<PositionReviewResponse> {
  const symbol = input.symbol.toUpperCase();
  const cacheKey = `tool:position-review:${symbol}:${input.costBasis ?? ""}:${input.currentValue ?? ""}:${input.portfolioContext ?? ""}`;
  const needsSemiContext = symbolUsesSemiconductorContext(symbol);

  return getCached(cacheKey, CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    const finviz = await safeFetchFinvizHomepage();
    if (finviz.warning) {
      warnings.push(finviz.warning);
    }

    const futuresResult = await getFutures();
    warnings.push(...(futuresResult.warnings ?? []));

    let semiResult: SemiconductorStrengthResponse | null = null;
    if (needsSemiContext) {
      semiResult = await getSemiconductorStrength();
      warnings.push(...(semiResult.warnings ?? []));
    }

    const breadth = finviz.data?.breadth ?? emptyBreadth();
    const marketBias = computeMarketBias(futuresResult.futures, breadth);

    const quoteSymbols = needsSemiContext
      ? [...new Set([symbol, ...SEMICONDUCTOR_SYMBOLS])]
      : [symbol];
    const quoteResult = await fetchQuotes(quoteSymbols, {
      finvizSnapshot: finviz.data ?? null,
    });
    warnings.push(...quoteResult.warnings);

    if (quoteResult.diagnostics.yahooSkipped) {
      warnings.push("Yahoo Finance skipped (rate-limited)");
    } else if (quoteResult.diagnostics.yahooBatchResolved === 0) {
      warnings.push(
        "Yahoo Finance batch returned no data — quote confidence may be reduced",
      );
    }

    const semiconductorStrength = needsSemiContext
      ? computeSemiconductorStrength(
          quoteResult.quotes,
          finviz.data?.majorNews ?? [],
        )
      : neutralSemiconductorStrength();

    const snapshot = {
      topGainers: finviz.data?.topGainers ?? [],
      topLosers: finviz.data?.topLosers ?? [],
      unusualVolume: finviz.data?.unusualVolume ?? [],
      majorNews: finviz.data?.majorNews ?? [],
    };

    let earningsRisk: string | null = null;
    const calendar = await getEarningsCalendar(14);
    warnings.push(...(calendar.warnings ?? []));
    const upcoming = calendar.earnings.find((item) => item.symbol.toUpperCase() === symbol);
    if (upcoming) {
      earningsRisk = formatEarningsRisk(upcoming);
    }

    const quote = quoteResult.quotes.get(symbol) ?? null;
    const headline = await fetchYahooNewsHeadline(symbol);
    const finvizLists = finvizListsForSymbol(symbol, snapshot);

    const signal = scoreWatchlistSymbol({
      symbol,
      quote,
      finvizLists,
      headline,
      marketBias,
      semiconductorStrength,
      nasdaqFuturesChange: futuresResult.futures.nasdaq100.changePercent,
    });

    return reviewPosition({
      symbol,
      costBasis: input.costBasis,
      currentValue: input.currentValue,
      portfolioContext: input.portfolioContext,
      signal,
      marketBias,
      semiconductorStrength,
      nasdaqFuturesChange: futuresResult.futures.nasdaq100.changePercent,
      sources: {
        quoteSource: signal.quoteSource ?? null,
        semiconductorSource: semiResult?.source ?? null,
        futuresSource: futuresResult.source,
      },
      warnings: warnings.length > 0 ? [...new Set(warnings)] : undefined,
      earningsRisk,
    });
  }, {
    ttlForValue: (value) =>
      detectMarketSession() === "premarket" && value.watchlistSignal.usingPriorSession
        ? DEGRADED_CACHE_TTL_MS
        : CACHE_TTL.MARKET_DATA_MS,
  });
}

export async function getDailyBriefing(input: {
  focusSymbols: string[];
  portfolioContext?: string;
  positions?: Array<{
    symbol: string;
    costBasis?: number;
    currentValue?: number;
  }>;
}): Promise<DailyBriefingResponse> {
  const cacheKey = `tool:briefing:${input.focusSymbols.join(",")}:${input.portfolioContext ?? ""}:${JSON.stringify(input.positions ?? [])}`;
  return getCached(cacheKey, CACHE_TTL.DAILY_REPORT_MS, async () => {
    const warnings: string[] = [];

    const [futuresResult, premarket, breadthResult, finviz, watchlistSignals, semiResult] =
      await Promise.all([
        getFutures(),
        getPremarketMovers(15),
        getMarketBreadth(),
        safeFetchFinvizHomepage(),
        getWatchlistSignals(input.focusSymbols),
        getSemiconductorStrength(),
      ]);

    warnings.push(...(futuresResult.warnings ?? []));
    warnings.push(...(premarket.warnings ?? []));
    warnings.push(...(breadthResult.warnings ?? []));
    if (finviz.warning) warnings.push(finviz.warning);
    warnings.push(...(watchlistSignals.warnings ?? []));
    warnings.push(...(semiResult.warnings ?? []));

    const marketBiasResult = computeMarketBias(
      futuresResult.futures,
      breadthResult.breadth,
    );

    const news = buildBriefingNews(finviz.data ?? null);
    const keyDrivers: string[] = [];

    if (finviz.data?.marketSummaryHeadline) {
      keyDrivers.push(finviz.data.marketSummaryHeadline);
    }
    if (premarket.leaders[0]) {
      keyDrivers.push(
        `Premarket leader: ${premarket.leaders[0].symbol} (${premarket.leaders[0].changePercent ?? "n/a"}%)`,
      );
    }
    if (futuresResult.futures.crudeOil.changePercent != null) {
      keyDrivers.push(
        `Crude oil futures ${futuresResult.futures.crudeOil.changePercent >= 0 ? "+" : ""}${futuresResult.futures.crudeOil.changePercent.toFixed(2)}%`,
      );
    }
    for (const item of news.filter((entry) => entry.impact === "high").slice(0, 3)) {
      keyDrivers.push(item.headline);
    }

    const semiStrength = semiResultToStrength(semiResult);

    const portfolioNotes = buildPortfolioNotes({
      positions: input.positions,
      portfolioContext: input.portfolioContext,
      semiconductorStrength: semiStrength,
      marketBias: marketBiasResult,
      watchlistSignals: watchlistSignals.signals,
    });

    const risks: string[] = [
      "Data is for research only; quotes may be delayed.",
      "Leveraged ETFs (e.g. SOXL) carry elevated volatility risk.",
    ];
    if (marketBiasResult.bias === "bearish") {
      risks.push("Bearish futures/breadth backdrop may increase downside volatility.");
    }
    if (news.some((item) => item.impact === "high" && item.sentiment === "negative")) {
      risks.push("High-impact negative headlines may increase near-term volatility.");
    }
    if (input.portfolioContext) {
      risks.push(`Portfolio context noted: ${input.portfolioContext}`);
    }

    const briefingUsesPriorSession =
      semiStrength.usingPriorSession ||
      watchlistSignals.signals.some((signal) => signal.usingPriorSession);
    const briefingPhase = quoteSession(detectMarketSession());
    if (
      briefingUsesPriorSession &&
      (briefingPhase === "premarket" || briefingPhase === "regular")
    ) {
      warnings.push(PRIOR_SESSION_CONFIDENCE_WARNING);
    }
    const briefingConfidence = capConfidenceForStaleSession(
      marketBiasResult.confidence,
      briefingUsesPriorSession,
    );

    const summaryParts = [
      `${biasLabelWithConfidence(marketBiasResult.bias, briefingConfidence)} market bias (${briefingConfidence}% confidence).`,
      `Nasdaq 100 futures ${futuresResult.futures.nasdaq100.changePercent ?? "n/a"}%.`,
      semiResult.summary,
    ];

    const dataFreshness = computeAggregateDataFreshness([
      computeDataFreshness({ timestamp: futuresResult.timestamp }),
      computeDataFreshness({ timestamp: premarket.timestamp }),
      computeDataFreshness({ timestamp: breadthResult.timestamp }),
      ...watchlistSignals.signals.map((signal) => signal.dataFreshness),
    ]);

    return {
      timestamp: new Date().toISOString(),
      dataFreshness,
      marketBias: marketBiasResult.bias,
      confidence: briefingConfidence,
      summary: summaryParts.join(" "),
      sources: {
        futuresSource: futuresResult.source,
        premarketSource: premarket.source,
        breadthSource: breadthResult.source,
        newsSource: "Finviz",
        semiconductorSource: semiResult.source,
        watchlistSource: "Finviz + Yahoo Finance",
      },
      keyDrivers,
      news,
      futures: futuresResult.futures,
      premarketMovers: premarket,
      breadth: breadthResult.breadth,
      sectorNotes: buildSectorNotes(
        semiStrength,
        futuresResult.futures,
        finviz.data?.majorNews ?? [],
      ),
      watchlistSignals: watchlistSignals.signals,
      semiconductorStrength: {
        sectorScore: semiResult.sectorScore,
        bias: semiResult.bias,
        confidence: semiResult.confidence,
        leaders: semiResult.leaders,
        laggards: semiResult.laggards,
        summary: semiResult.summary,
      },
      portfolioNotes,
      risks,
      suggestedQuestions: buildSuggestedQuestions(
        input.focusSymbols,
        marketBiasResult.bias,
      ),
      warnings: [...new Set(warnings)],
    };
  });
}
