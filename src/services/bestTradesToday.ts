import { CACHE_TTL } from "./cache.js";
import { safeFetchFinvizHomepage } from "./finviz.js";
import { portfolioFromAccountContext } from "./portfolio.js";
import { buildPortfolioRotationPlan } from "./portfolioRotation.js";
import {
  buildTradeSetup,
  classifyActionWindow,
  classifyMarketCondition,
  classifySetupType,
  type MarketAnalysisBundle,
  type SymbolAnalysisInput,
} from "./tradeAnalysis.js";
import { loadTradingContext } from "./tradingContext.js";
import {
  isLeveragedEtf,
  isSemiconductorSymbol,
} from "./scoring.js";
import {
  SEMICONDUCTOR_SYMBOLS,
  type SnapshotStock,
} from "../types/market.js";
import type { DataFreshness } from "../types/market.js";
import type {
  BestTradeCandidate,
  BestTradesTodayResponse,
  BestTradeSuggestedAction,
  PortfolioAccountContext,
  RiskTolerance,
  SetupType,
  TradeCandidateScores,
  TradeSetupSources,
  TradeTimeframe,
} from "../types/trading.js";
import { TRADING_DISCLAIMER } from "../types/trading.js";
import { detectMarketSession } from "../utils/marketSession.js";
import { prefixPriorSession, PRIOR_SESSION_SUMMARY } from "../utils/sessionQuote.js";
import { logger } from "../utils/logger.js";

const MEGA_CAP_TECH = ["AAPL", "MSFT", "GOOGL", "META", "AMZN", "NVDA"] as const;
const INDEX_ETFS = ["QQQ", "SOXL", "TQQQ", "SPY"] as const;
const HIGH_LIQUIDITY = new Set<string>([
  ...MEGA_CAP_TECH,
  ...INDEX_ETFS,
  ...SEMICONDUCTOR_SYMBOLS,
]);

const UNIVERSE_CAP = 40;
const TIME_BUDGET_MS = 20_000;
const QUOTE_CONCURRENCY = 8;
const QUOTE_TIMEOUT_MS = 5_000;

interface StoredBestTrades {
  data: BestTradesTodayResponse;
  storedAt: number;
}

const freshResults = new Map<string, StoredBestTrades>();
const lastGoodResults = new Map<string, StoredBestTrades>();

const SCORE_WEIGHTS = {
  momentum: 0.2,
  relativeStrength: 0.15,
  volume: 0.15,
  catalyst: 0.15,
  trend: 0.1,
  riskReward: 0.1,
  liquidity: 0.05,
  marketAlignment: 0.1,
} as const;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function scaleToTen(value: number, min: number, max: number): number {
  if (max <= min) {
    return 5;
  }
  return clamp(((value - min) / (max - min)) * 10, 0, 10);
}

function mapSetupType(setupType: SetupType, changePercent: number | null): SetupType {
  if (setupType === "continuation" && changePercent != null && changePercent > 1.5) {
    return "momentum";
  }
  if (setupType === "continuation") {
    return "momentum";
  }
  return setupType;
}

function computeSubScores(input: {
  analysis: SymbolAnalysisInput;
  market: MarketAnalysisBundle;
  setup: ReturnType<typeof buildTradeSetup>;
}): TradeCandidateScores {
  const { analysis, market, setup } = input;
  const changePercent = analysis.signal.changePercent;
  const finvizLists = analysis.finvizLists;

  const momentumScore = scaleToTen(changePercent ?? 0, -3, 5);
  const relativeStrengthScore = scaleToTen(setup.relativeStrengthScore, 30, 85);

  let volumeScore = 4;
  if (finvizLists.includes("unusualVolume")) {
    volumeScore = 9;
  } else if (finvizLists.includes("topGainers")) {
    volumeScore = 7;
  }
  if ((analysis.quote?.volume ?? 0) > 5_000_000) {
    volumeScore = Math.max(volumeScore, 8);
  }

  let catalystScore = 3;
  if (finvizLists.includes("majorNews")) {
    catalystScore = 8;
  }
  if (analysis.signal.headline) {
    catalystScore = Math.max(catalystScore, 6);
  }
  if (finvizLists.includes("topGainers") || finvizLists.includes("unusualVolume")) {
    catalystScore = Math.max(catalystScore, 7);
  }

  const trendScore = scaleToTen(analysis.signal.score, 3, 8.5);
  const riskRewardScore = scaleToTen(setup.riskReward.target1RR, 0.8, 3);
  const liquidityScore = HIGH_LIQUIDITY.has(analysis.symbol) ? 9 : 5;

  let marketAlignmentScore = 5;
  if (market.marketBias.bias === "bullish" && analysis.signal.bias === "bullish") {
    marketAlignmentScore = 9;
  } else if (market.marketBias.bias === "bearish" && analysis.signal.bias === "bearish") {
    marketAlignmentScore = 3;
  } else if (market.marketBias.bias === "neutral") {
    marketAlignmentScore = 6;
  } else {
    marketAlignmentScore = 4;
  }

  return {
    momentumScore: Number(momentumScore.toFixed(1)),
    relativeStrengthScore: Number(relativeStrengthScore.toFixed(1)),
    volumeScore: Number(volumeScore.toFixed(1)),
    catalystScore: Number(catalystScore.toFixed(1)),
    trendScore: Number(trendScore.toFixed(1)),
    riskRewardScore: Number(riskRewardScore.toFixed(1)),
    liquidityScore: Number(liquidityScore.toFixed(1)),
    marketAlignmentScore: Number(marketAlignmentScore.toFixed(1)),
  };
}

function computeConvictionScore(
  scores: TradeCandidateScores,
  penalties: number,
): number {
  const weighted =
    scores.momentumScore * SCORE_WEIGHTS.momentum +
    scores.relativeStrengthScore * SCORE_WEIGHTS.relativeStrength +
    scores.volumeScore * SCORE_WEIGHTS.volume +
    scores.catalystScore * SCORE_WEIGHTS.catalyst +
    scores.trendScore * SCORE_WEIGHTS.trend +
    scores.riskRewardScore * SCORE_WEIGHTS.riskReward +
    scores.liquidityScore * SCORE_WEIGHTS.liquidity +
    scores.marketAlignmentScore * SCORE_WEIGHTS.marketAlignment;

  return clamp(Math.round(weighted * 10 - penalties), 0, 100);
}

function determineBestTradeAction(
  convictionScore: number,
  setupType: SetupType,
  isHeld: boolean,
): BestTradeSuggestedAction {
  if (setupType === "avoid" || convictionScore < 35) {
    return "avoid";
  }
  if (isHeld && convictionScore < 50) {
    return "trim";
  }
  if (isHeld && convictionScore >= 50) {
    return "hold";
  }
  if (convictionScore >= 70) {
    return "buy_watch";
  }
  if (convictionScore >= 45) {
    return "wait_for_trigger";
  }
  return "avoid";
}

function buildWhyThisTrade(
  symbol: string,
  scores: TradeCandidateScores,
  setupType: SetupType,
  convictionScore: number,
): string {
  const strengths: string[] = [];
  if (scores.relativeStrengthScore >= 7) {
    strengths.push("relative strength");
  }
  if (scores.momentumScore >= 7) {
    strengths.push("momentum");
  }
  if (scores.volumeScore >= 7) {
    strengths.push("volume confirmation");
  }
  if (scores.catalystScore >= 7) {
    strengths.push("catalyst support");
  }

  const label =
    strengths.length > 0
      ? strengths.join(", ")
      : "mixed signals";

  return `${symbol} candidate (${setupType}) scores ${convictionScore}/100 with ${label}. Research framework only — verify trigger before acting.`;
}

function buildCandidateRisks(input: {
  symbol: string;
  setup: ReturnType<typeof buildTradeSetup>;
  marketCondition: ReturnType<typeof classifyMarketCondition>;
  convictionScore: number;
}): string[] {
  const risks = [...input.setup.catalysts.bearishCatalysts.slice(0, 2)];
  if (input.setup.quoteWarnings.length > 0) {
    risks.push(input.setup.quoteWarnings[0]!);
  }
  if (isLeveragedEtf(input.symbol)) {
    risks.push("Leveraged ETF — amplified volatility and decay risk");
  }
  if (input.marketCondition === "choppy") {
    risks.push("Market is choppy — needs stronger confirmation");
  }
  if (input.convictionScore < 60) {
    risks.push("Moderate conviction — wait for entry trigger");
  }
  if (risks.length === 0) {
    risks.push("Verify quotes with broker before acting");
  }
  return [...new Set(risks)].slice(0, 5);
}

function buildCatalystList(analysis: SymbolAnalysisInput): string[] {
  const catalysts: string[] = [];
  if (analysis.finvizLists.includes("unusualVolume")) {
    catalysts.push("Unusual volume");
  }
  if (analysis.finvizLists.includes("topGainers")) {
    catalysts.push("Top gainer momentum");
  }
  if (analysis.finvizLists.includes("majorNews")) {
    catalysts.push("Major news catalyst");
  }
  if (isSemiconductorSymbol(analysis.symbol)) {
    catalysts.push("Semiconductor sector candidate");
  }
  if (MEGA_CAP_TECH.includes(analysis.symbol as (typeof MEGA_CAP_TECH)[number])) {
    catalysts.push("Mega-cap liquidity");
  }
  return catalysts.slice(0, 5);
}

/**
 * One Finviz snapshot, ranked by volume then absolute move, capped so the
 * tool never deep-scans hundreds of symbols. Core names fill leftover slots
 * only when the snapshot is thinner than the cap.
 */
export function selectUniverseSymbols(
  movers: SnapshotStock[],
  cap = UNIVERSE_CAP,
): string[] {
  const best = new Map<string, { symbol: string; volume: number; momentum: number }>();
  for (const item of movers) {
    const symbol = item.symbol?.trim().toUpperCase();
    if (!symbol) {
      continue;
    }
    const volume = item.volume ?? 0;
    const momentum = Math.abs(item.changePercent ?? 0);
    const existing = best.get(symbol);
    if (
      !existing ||
      volume > existing.volume ||
      (volume === existing.volume && momentum > existing.momentum)
    ) {
      best.set(symbol, { symbol, volume, momentum });
    }
  }

  const ranked = [...best.values()]
    .sort(
      (a, b) =>
        b.volume - a.volume ||
        b.momentum - a.momentum ||
        a.symbol.localeCompare(b.symbol),
    )
    .map((item) => item.symbol);

  const selected: string[] = [];
  const seen = new Set<string>();
  const push = (symbol: string) => {
    if (selected.length >= cap || seen.has(symbol)) {
      return;
    }
    seen.add(symbol);
    selected.push(symbol);
  };

  for (const symbol of ranked) {
    push(symbol);
  }
  if (selected.length < cap) {
    for (const symbol of [...MEGA_CAP_TECH, ...INDEX_ETFS, ...SEMICONDUCTOR_SYMBOLS]) {
      push(symbol);
    }
  }
  return selected;
}

export async function buildCandidateUniverse(input: {
  symbols?: string[];
  sourceWarnings: string[];
}): Promise<{ symbols: string[]; finviz: Awaited<ReturnType<typeof safeFetchFinvizHomepage>> | null }> {
  if (input.symbols && input.symbols.length > 0) {
    return {
      symbols: [...new Set(input.symbols.map((symbol) => symbol.toUpperCase()))].slice(
        0,
        UNIVERSE_CAP,
      ),
      finviz: null,
    };
  }

  const finvizStarted = Date.now();
  const finviz = await safeFetchFinvizHomepage();
  logger.info("[best_trades] stage", {
    stage: "universe_finviz",
    durationMs: Date.now() - finvizStarted,
    ok: Boolean(finviz.data),
  });
  if (finviz.warning) {
    input.sourceWarnings.push(finviz.warning);
  }
  if (!finviz.data) {
    input.sourceWarnings.push("Finviz snapshot unavailable for candidate universe");
    return {
      symbols: selectUniverseSymbols([], UNIVERSE_CAP),
      finviz,
    };
  }

  const symbols = selectUniverseSymbols(
    [
      ...finviz.data.topGainers,
      ...finviz.data.topLosers,
      ...finviz.data.unusualVolume,
      ...finviz.data.newHighs,
      ...finviz.data.majorNews,
    ],
    UNIVERSE_CAP,
  );
  logger.info("[best_trades] stage", {
    stage: "universe_ranked",
    symbols: symbols.length,
    cap: UNIVERSE_CAP,
  });
  return { symbols, finviz };
}

function scoreCandidate(input: {
  analysis: SymbolAnalysisInput;
  market: MarketAnalysisBundle;
  marketCondition: ReturnType<typeof classifyMarketCondition>;
  riskTolerance: RiskTolerance;
  timeframe: TradeTimeframe;
  heldSymbols: Set<string>;
}): BestTradeCandidate | null {
  const setup = buildTradeSetup({
    symbolAnalysis: input.analysis,
    market: input.market,
    account: {
      riskTolerance: input.riskTolerance,
      timeframe: input.timeframe,
    },
  });

  if (setup.currentPrice == null && setup.previousClose == null) {
    return null;
  }

  const scores = computeSubScores({
    analysis: input.analysis,
    market: input.market,
    setup,
  });

  let penalties = 0;
  if (input.marketCondition === "choppy") {
    penalties += 12;
  } else if (input.marketCondition === "riskOff") {
    penalties += 18;
  }
  if (
    isLeveragedEtf(input.analysis.symbol) &&
    scores.momentumScore < 7
  ) {
    penalties += 15;
  }
  if (setup.dataFreshness === "stale") {
    penalties += 20;
  }

  const symbolIsPriorSession = input.analysis.signal.usingPriorSession === true;
  let convictionScore = computeConvictionScore(scores, penalties);
  if (symbolIsPriorSession) {
    convictionScore = Math.min(convictionScore, 50);
  }
  const changePercent = input.analysis.signal.changePercent ?? null;
  const rawSetup = classifySetupType({
    symbol: input.analysis.symbol,
    changePercent,
    signal: input.analysis.signal,
    relativeStrengthScore: setup.relativeStrengthScore,
    marketBias: input.market.marketBias,
  });
  const setupType = mapSetupType(rawSetup, changePercent);
  const isHeld = input.heldSymbols.has(input.analysis.symbol);

  return {
    rank: 0,
    symbol: input.analysis.symbol,
    companyName: input.analysis.quote?.shortName ?? null,
    currentPrice: setup.currentPrice,
    bias: setup.bias,
    setupType,
    convictionScore,
    suggestedAction: determineBestTradeAction(convictionScore, setupType, isHeld),
    entryZone: setup.entryZone,
    stopLoss: setup.stopLoss,
    profitTargets: setup.profitTargets,
    riskReward: setup.riskReward,
    scores,
    catalysts: buildCatalystList(input.analysis),
    risks: [
      ...(symbolIsPriorSession
        ? [
            PRIOR_SESSION_SUMMARY,
            detectMarketSession() === "premarket"
              ? "Premarket quote unavailable; using prior session."
              : "Confidence capped at 50 because this quote is the prior session.",
          ]
        : []),
      ...buildCandidateRisks({
        symbol: input.analysis.symbol,
        setup,
        marketCondition: input.marketCondition,
        convictionScore,
      }),
    ],
    whyThisTrade: buildWhyThisTrade(
      input.analysis.symbol,
      scores,
      setupType,
      convictionScore,
    ),
    invalidationConditions: setup.invalidationConditions,
    usingPriorSession: symbolIsPriorSession,
  };
}

function sourceLabel(sources: TradeSetupSources): string {
  return [sources.quoteSource, sources.futuresSource, sources.breadthSource]
    .filter((item): item is string => Boolean(item))
    .join(" + ");
}

function withEnvelope(
  response: BestTradesTodayResponse,
  extras: {
    cached: boolean;
    cachedAt: string | null;
    dataFreshness: DataFreshness;
    elapsedMs: number;
    partial?: boolean;
  },
): BestTradesTodayResponse {
  const warnings = [...new Set(response.sourceWarnings)];
  return {
    ...response,
    source: response.source ?? sourceLabel(response.sources),
    warnings,
    sourceWarnings: warnings,
    cached: extras.cached,
    cachedAt: extras.cachedAt,
    dataFreshness: extras.dataFreshness,
    elapsedMs: extras.elapsedMs,
    partial: extras.partial ?? response.partial ?? false,
  };
}

function failureResponse(input: {
  timeframe: TradeTimeframe;
  riskTolerance: RiskTolerance;
  stage: string;
  elapsedMs: number;
  error: string;
}): BestTradesTodayResponse {
  const warning = `get_best_trades_today failed during ${input.stage} after ${input.elapsedMs}ms: ${input.error}`;
  return {
    timestamp: new Date().toISOString(),
    disclaimer: TRADING_DISCLAIMER,
    timeframe: input.timeframe,
    riskTolerance: input.riskTolerance,
    marketCondition: "choppy",
    actionWindow: "avoid",
    candidateCount: 0,
    source: "none",
    sources: {},
    dataFreshness: "stale",
    sourceWarnings: [warning],
    warnings: [warning],
    results: [],
    summary: warning,
    partial: false,
    cached: false,
    cachedAt: null,
    elapsedMs: input.elapsedMs,
    error: input.error,
    failingStage: input.stage,
  };
}

export async function getBestTradesToday(input: {
  symbols?: string[];
  maxResults?: number;
  timeframe?: TradeTimeframe;
  riskTolerance?: RiskTolerance;
  accountContext?: PortfolioAccountContext;
}): Promise<BestTradesTodayResponse> {
  const maxResults = input.maxResults ?? 10;
  const timeframe = input.timeframe ?? "swing_1_5_days";
  const riskTolerance = input.riskTolerance ?? "balanced";
  const cacheKey = `tool:best-trades:${JSON.stringify({ ...input, maxResults, timeframe, riskTolerance })}`;
  const started = Date.now();

  const fresh = freshResults.get(cacheKey);
  if (fresh && Date.now() - fresh.storedAt < CACHE_TTL.MARKET_DATA_MS) {
    const elapsedMs = Date.now() - started;
    logger.info("[best_trades] total", {
      durationMs: elapsedMs,
      cached: true,
      results: fresh.data.results.length,
    });
    return withEnvelope(fresh.data, {
      cached: true,
      cachedAt: new Date(fresh.storedAt).toISOString(),
      dataFreshness: "cached",
      elapsedMs,
      partial: fresh.data.partial,
    });
  }

  let stage = "universe";
  try {
    const deadlineAt = started + TIME_BUDGET_MS;
    const sourceWarnings: string[] = [];
    const stageDurations: Array<{ stage: string; durationMs: number }> = [];
    const universeStarted = Date.now();
    const universe = await buildCandidateUniverse({
      symbols: input.symbols,
      sourceWarnings,
    });
    const symbols = universe.symbols;
    stageDurations.push({ stage: "universe", durationMs: Date.now() - universeStarted });
    logger.info("[best_trades] stage", {
      stage: "universe",
      durationMs: stageDurations.at(-1)!.durationMs,
      symbols: symbols.length,
    });

    stage = "trading_context";
    const contextStarted = Date.now();
    const { market, symbolAnalyses, warnings, stages: contextStages } = await loadTradingContext(symbols, {
      quotes: {
        finvizSnapshot: universe.finviz?.data ?? null,
        deadlineAt,
        concurrency: QUOTE_CONCURRENCY,
        perCallTimeoutMs: QUOTE_TIMEOUT_MS,
        skipCorroboration: true,
      },
    });
    const tradingContextMs = Date.now() - contextStarted;
    stageDurations.push({ stage: "trading_context", durationMs: tradingContextMs });
    stageDurations.push(...contextStages);
    logger.info("[best_trades] stage", {
      stage: "trading_context",
      durationMs: tradingContextMs,
      analyses: symbolAnalyses.size,
    });
    sourceWarnings.push(...warnings, ...market.warnings);

    const budgetHit = Date.now() >= deadlineAt;
    const skipped = sourceWarnings.filter((warning) =>
      /time budget|timed out/i.test(warning),
    );
    if (budgetHit && skipped.length === 0) {
      sourceWarnings.push(
        "Stopped after the 20s time budget. Returning candidates scored so far.",
      );
    }

    const marketSession = detectMarketSession();
    const marketCondition = classifyMarketCondition({
      marketBias: market.marketBias,
      breadth: market.breadth,
      nasdaqFuturesChange: market.nasdaqFuturesChange,
    });
    const actionWindow = classifyActionWindow(marketCondition, marketSession);

    const portfolio = input.accountContext
      ? portfolioFromAccountContext(input.accountContext)
      : null;
    const heldSymbols = new Set(
      portfolio?.equityPositions.map((position) => position.symbol.toUpperCase()) ?? [],
    );

    stage = "scoring";
    const scoringStarted = Date.now();
    const scored: BestTradeCandidate[] = [];
    for (const symbol of symbols) {
      const analysis = symbolAnalyses.get(symbol);
      if (!analysis) {
        continue;
      }
      const candidate = scoreCandidate({
        analysis,
        market,
        marketCondition,
        riskTolerance,
        timeframe,
        heldSymbols,
      });
      if (candidate) {
        scored.push(candidate);
      }
    }
    stageDurations.push({ stage: "scoring", durationMs: Date.now() - scoringStarted });
    logger.info("[best_trades] stage", {
      stage: "scoring",
      durationMs: stageDurations.at(-1)!.durationMs,
      scored: scored.length,
    });

    stage = "response";
    const responseStarted = Date.now();
    scored.sort((a, b) => b.convictionScore - a.convictionScore);
    const results = scored.slice(0, maxResults).map((item, index) => ({
      ...item,
      rank: index + 1,
    }));

    const portfolioRotationPlan =
      portfolio != null
        ? buildPortfolioRotationPlan({ portfolio, results, heldSymbols })
        : undefined;

    const partial = budgetHit || skipped.length > 0;
    const top = results[0];
    const priorRows = results.filter((row) => row.usingPriorSession).length;
    if (priorRows > 0 && priorRows < results.length) {
      sourceWarnings.push(`${priorRows} of ${results.length} rows use prior-session quotes`);
    }
    const summary = prefixPriorSession(
      top
        ? `Top candidate: ${top.symbol} (${top.convictionScore}/100, ${top.setupType}). ${actionWindow} action window. ${TRADING_DISCLAIMER}`
        : `No high-conviction candidates found in current market conditions. ${TRADING_DISCLAIMER}`,
      results.length > 0 && priorRows === results.length,
    );

    stageDurations.push({ stage: "response", durationMs: Date.now() - responseStarted });
    const elapsedMs = Date.now() - started;
    const response = withEnvelope(
      {
        timestamp: new Date().toISOString(),
        disclaimer: TRADING_DISCLAIMER,
        timeframe,
        riskTolerance,
        marketCondition,
        actionWindow,
        candidateCount: symbols.length,
        sources: market.sources,
        sourceWarnings,
        results,
        portfolioRotationPlan,
        summary,
        partial,
        stages: stageDurations,
      },
      {
        cached: false,
        cachedAt: null,
        dataFreshness: partial ? "stale" : "fresh",
        elapsedMs,
        partial,
      },
    );
    logger.info("[best_trades] stage", {
      stage: "response",
      durationMs: Date.now() - responseStarted,
      results: results.length,
      partial,
    });
    const slowest = stageDurations.reduce((best, item) =>
      item.durationMs > best.durationMs ? item : best,
    );
    logger.info("[best_trades] total", {
      durationMs: elapsedMs,
      symbols: symbols.length,
      results: results.length,
      partial,
      slowestStage: slowest.stage,
      slowestMs: slowest.durationMs,
    });

    const stored = { data: response, storedAt: Date.now() };
    freshResults.set(cacheKey, stored);
    lastGoodResults.set(cacheKey, stored);
    return response;
  } catch (error) {
    const elapsedMs = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    logger.error("[best_trades] failed", { stage, elapsedMs, error: message });
    const previous = lastGoodResults.get(cacheKey);
    if (previous) {
      const warning = `Fresh computation failed during ${stage} after ${elapsedMs}ms (${message}). Returning the last cached result.`;
      const warnings = [...new Set([...(previous.data.warnings ?? previous.data.sourceWarnings), warning])];
      return withEnvelope(
        { ...previous.data, sourceWarnings: warnings, warnings },
        {
          cached: true,
          cachedAt: new Date(previous.storedAt).toISOString(),
          dataFreshness: "cached",
          elapsedMs,
          partial: previous.data.partial,
        },
      );
    }
    return failureResponse({
      timeframe,
      riskTolerance,
      stage,
      elapsedMs,
      error: message,
    });
  }
}
