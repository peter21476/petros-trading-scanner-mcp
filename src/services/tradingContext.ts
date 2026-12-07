import { safeFetchFinvizHomepage } from "./finviz.js";
import { fetchQuotes, type FetchQuotesOptions } from "./quotes.js";
import { getPremarketQuotes } from "./premarketQuotes.js";
import { detectMarketSession } from "../utils/marketSession.js";
import {
  computeMarketBias,
  computeSemiconductorStrength,
  neutralSemiconductorStrength,
  scoreWatchlistSymbol,
  symbolUsesSemiconductorContext,
} from "./scoring.js";
import { getFutures } from "./marketData.js";
import { emptyBreadth, SEMICONDUCTOR_SYMBOLS } from "../types/market.js";
import type { MarketAnalysisBundle, SymbolAnalysisInput } from "./tradeAnalysis.js";
import { logger } from "../utils/logger.js";

interface FinvizSnapshotLists {
  topGainers: { symbol: string }[];
  topLosers: { symbol: string }[];
  unusualVolume: { symbol: string }[];
  majorNews: { symbol: string }[];
}

function finvizListsForSymbol(symbol: string, snapshot: FinvizSnapshotLists): string[] {
  const upper = symbol.toUpperCase();
  const lists: string[] = [];
  if (snapshot.topGainers.some((s) => s.symbol === upper)) lists.push("topGainers");
  if (snapshot.topLosers.some((s) => s.symbol === upper)) lists.push("topLosers");
  if (snapshot.unusualVolume.some((s) => s.symbol === upper)) lists.push("unusualVolume");
  if (snapshot.majorNews.some((s) => s.symbol === upper)) lists.push("majorNews");
  return lists;
}

export async function loadTradingContext(
  symbols: string[],
  options?: { quotes?: FetchQuotesOptions },
): Promise<{
  market: MarketAnalysisBundle;
  symbolAnalyses: Map<string, SymbolAnalysisInput>;
  warnings: string[];
  stages: Array<{ stage: string; durationMs: number }>;
}> {
  const warnings: string[] = [];
  const stages: Array<{ stage: string; durationMs: number }> = [];
  const contextStarted = Date.now();
  let stageStarted = Date.now();
  const finviz = await safeFetchFinvizHomepage();
  stages.push({ stage: "context_finviz", durationMs: Date.now() - stageStarted });
  logger.info("[best_trades] stage", {
    stage: "context_finviz",
    durationMs: stages.at(-1)!.durationMs,
    ok: Boolean(finviz.data),
  });
  if (finviz.warning) {
    warnings.push(finviz.warning);
  }

  stageStarted = Date.now();
  const futuresResult = await getFutures();
  stages.push({ stage: "context_futures", durationMs: Date.now() - stageStarted });
  logger.info("[best_trades] stage", {
    stage: "context_futures",
    durationMs: stages.at(-1)!.durationMs,
    source: futuresResult.source,
  });
  warnings.push(...(futuresResult.warnings ?? []));

  const breadth = finviz.data?.breadth ?? emptyBreadth();
  const marketBias = computeMarketBias(futuresResult.futures, breadth);
  const nasdaqFuturesChange = futuresResult.futures.nasdaq100.changePercent;

  const needsSemi = symbols.some((symbol) => symbolUsesSemiconductorContext(symbol));
  const quoteSymbols = [
    ...new Set([
      ...symbols.map((s) => s.toUpperCase()),
      ...(needsSemi ? [...SEMICONDUCTOR_SYMBOLS] : []),
    ]),
  ];

  stageStarted = Date.now();
  const premarketBatch =
    options?.quotes?.skipPremarket || detectMarketSession() !== "premarket"
      ? undefined
      : await getPremarketQuotes(quoteSymbols);
  const quoteResult = await fetchQuotes(quoteSymbols, {
    finvizSnapshot: options?.quotes?.finvizSnapshot ?? finviz.data ?? null,
    deadlineAt: options?.quotes?.deadlineAt,
    concurrency: options?.quotes?.concurrency,
    perCallTimeoutMs: options?.quotes?.perCallTimeoutMs,
    skipCorroboration: options?.quotes?.skipCorroboration,
    skipPremarket: options?.quotes?.skipPremarket,
    premarketBatch,
  });
  stages.push({ stage: "context_quotes", durationMs: Date.now() - stageStarted });
  stages.push(...quoteResult.stages);
  logger.info("[best_trades] stage", {
    stage: "context_quotes",
    durationMs: stages.at(-1 - quoteResult.stages.length)!.durationMs,
    requested: quoteSymbols.length,
    resolved: quoteResult.coverage.resolved,
  });
  warnings.push(...quoteResult.warnings);

  if (quoteResult.diagnostics.yahooSkipped) {
    warnings.push("Yahoo Finance skipped (rate-limited)");
  }

  const semiconductorStrength = needsSemi
    ? computeSemiconductorStrength(quoteResult.quotes, finviz.data?.majorNews ?? [])
    : neutralSemiconductorStrength();

  const snapshot: FinvizSnapshotLists = {
    topGainers: finviz.data?.topGainers ?? [],
    topLosers: finviz.data?.topLosers ?? [],
    unusualVolume: finviz.data?.unusualVolume ?? [],
    majorNews: finviz.data?.majorNews ?? [],
  };

  const symbolAnalyses = new Map<string, SymbolAnalysisInput>();
  for (const symbol of symbols) {
    const upper = symbol.toUpperCase();
    const quote = quoteResult.quotes.get(upper) ?? null;
    const finvizLists = finvizListsForSymbol(upper, snapshot);
    const signal = scoreWatchlistSymbol({
      symbol: upper,
      quote,
      finvizLists,
      headline: null,
      marketBias,
      semiconductorStrength,
      nasdaqFuturesChange,
    });
    symbolAnalyses.set(upper, { symbol: upper, quote, signal, finvizLists });
  }

  const market: MarketAnalysisBundle = {
    marketBias,
    semiconductorStrength,
    futures: futuresResult.futures,
    breadth,
    nasdaqFuturesChange,
    sources: {
      quoteSource: quoteResult.quotes.values().next().value?.source ?? null,
      futuresSource: futuresResult.source,
      breadthSource: "Finviz",
      semiconductorSource: needsSemi ? "Finviz + quotes" : null,
    },
    warnings,
  };

  logger.info("[best_trades] stage", {
    stage: "context_total",
    durationMs: Date.now() - contextStarted,
    symbols: symbols.length,
    analyses: symbolAnalyses.size,
  });

  return { market, symbolAnalyses, warnings, stages };
}
