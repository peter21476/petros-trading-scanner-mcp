import { CACHE_TTL } from "./cache.js";
import {
  fetchFinvizQuoteFacts,
  safeFetchFinvizHomepage,
  type FinvizQuoteFacts,
} from "./finviz.js";
import { getEarningsCalendar } from "./marketData.js";
import { portfolioFromAccountContext } from "./portfolio.js";
import { buildPortfolioRotationPlan } from "./portfolioRotation.js";
import {
  applyGapDiscipline,
  assessVolumeScore,
  catalystFromArticles,
  DEFENSIVE_SYMBOLS,
  earningsRiskText,
  extendedMoveRisk,
  guardSuggestedAction,
  isGapDown,
  isWeakMarket,
  liquidityScoreFromAverage,
  momentumScoreFromMoves,
  weakMarketRisk,
} from "./candidateScoring.js";
import {
  alternateBaseline,
  baselineFromPrint,
  INCONSISTENT_PRICE_RISK,
  listedWithinDays,
  previousSessionClose,
  rememberedSourceCloses,
  rememberTrustedBaseline,
  reviewDisplayedChange,
  selectPriceBaseline,
  trustedBaseline,
} from "./quoteBaseline.js";
import {
  buildTradeSetup,
  classifyActionWindow,
  classifyMarketCondition,
  classifySetupType,
  stopsFromVolatility,
  type MarketAnalysisBundle,
  type SymbolAnalysisInput,
} from "./tradeAnalysis.js";
import { getTickerNews } from "./tickerNews.js";
import { loadTradingContext } from "./tradingContext.js";
import { fetchFinnhubCandles } from "./finnhubCandles.js";
import { fetchYahooDailyBars } from "./yahooChart.js";
import { getPremarketQuotes, type PremarketQuoteBatch } from "./premarketQuotes.js";
import { scoreWatchlistSymbol } from "./scoring.js";
import { isLeveragedEtf } from "./scoring.js";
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
import { mapWithConcurrency } from "../utils/asyncPool.js";
import { detectMarketSession, getEasternClock, tradingDaysUntil } from "../utils/marketSession.js";
import { DEGRADED_CACHE_TTL_MS } from "./cache.js";
import { isYahooRateLimited } from "../utils/yahooRateLimit.js";
import type { TickerNewsArticle } from "../types/marketResearch.js";
import { prefixPriorSession, PRIOR_SESSION_SUMMARY } from "../utils/sessionQuote.js";
import { logger } from "../utils/logger.js";

const MEGA_CAP_TECH = ["AAPL", "MSFT", "GOOGL", "META", "AMZN", "NVDA"] as const;
const INDEX_ETFS = ["SOXL", "TQQQ"] as const;
/** Broad index ETFs are market context, not ranked long candidates. */
const CONTEXT_ONLY_SYMBOLS = new Set(["SPY", "QQQ"]);
const UNIVERSE_CAP = 40;
const PREMARKET_OVERLAY_LIMIT = 12;
const NEWS_CONCURRENCY = 8;
const NEWS_TIMEOUT_MS = 1_500;
const NEWS_BATCH_DEADLINE_MS = 3_000;
const FACTS_TIMEOUT_MS = 2_000;
const FACTS_DEADLINE_MS = 3_000;
const DAILY_BAR_TIMEOUT_MS = 2_000;
const DAILY_BAR_DEADLINE_MS = 3_500;
const DAILY_BAR_CONCURRENCY = 12;
const TIME_BUDGET_MS = 20_000;
const QUOTE_CONCURRENCY = 8;
const QUOTE_TIMEOUT_MS = 5_000;

interface StoredBestTrades {
  data: BestTradesTodayResponse;
  storedAt: number;
  ttlMs: number;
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

function roundScore(value: number): number {
  return Number(value.toFixed(1));
}

function sessionMoveForScore(analysis: SymbolAnalysisInput): number | null {
  if (analysis.signal.usingPriorSession) {
    return analysis.signal.sessionChangePercent ?? analysis.signal.changePercent ?? null;
  }
  return (
    analysis.signal.premarketChangePercent ??
    analysis.signal.changePercent ??
    analysis.signal.sessionChangePercent ??
    null
  );
}

function computeSubScores(input: {
  analysis: SymbolAnalysisInput;
  market: MarketAnalysisBundle;
  setup: ReturnType<typeof buildTradeSetup>;
  catalystScore: number;
  facts?: FinvizQuoteFacts | null;
  /** When set, this change replaces the quote percent, including a null. */
  sessionMove?: number | null;
  sessionMoveProvided?: boolean;
}): { scores: TradeCandidateScores; volumeScoreNote: string | null } {
  const { analysis, market, setup } = input;
  const changePercent = input.sessionMoveProvided
    ? (input.sessionMove ?? null)
    : sessionMoveForScore(analysis);
  const quoteVolume = analysis.quote?.volume ?? analysis.signal.volume ?? null;
  const printVolume =
    quoteVolume != null && quoteVolume > 0 ? quoteVolume : (input.facts?.volume ?? null);
  const averageVolume = input.facts?.averageVolume ?? null;
  const unusualVolume = analysis.finvizLists.includes("unusualVolume");
  const measuredVolume = assessVolumeScore({
    printVolume,
    averageVolume,
    easternMinutes: getEasternClock(new Date()).minutes,
    session: detectMarketSession(),
  });
  const volumeScore =
    measuredVolume.score == null
      ? null
      : unusualVolume
        ? roundScore(Math.min(10, measuredVolume.score + 1))
        : measuredVolume.score;

  let marketAlignmentScore = 4;
  if (market.marketBias.bias === "bullish" && analysis.signal.bias === "bullish") {
    marketAlignmentScore = 9;
  } else if (market.marketBias.bias === "bearish" && analysis.signal.bias === "bearish") {
    marketAlignmentScore = 3;
  } else if (market.marketBias.bias === "neutral") {
    marketAlignmentScore = 6;
  }

  return {
    scores: {
      momentumScore: momentumScoreFromMoves({
        sessionMove: changePercent,
        atrPct: input.facts?.atrPercent,
        fiveDayReturn: input.facts?.fiveDayReturn,
        twentyDayReturn: input.facts?.twentyDayReturn,
      }),
      relativeStrengthScore:
        changePercent == null ? null : roundScore(scaleToTen(setup.relativeStrengthScore, 30, 85)),
      volumeScore,
      catalystScore: input.catalystScore,
      trendScore: roundScore(scaleToTen(analysis.signal.score, 3, 8.5)),
      riskRewardScore: null,
      liquidityScore: liquidityScoreFromAverage({
        averageVolume,
        price: analysis.signal.price ?? analysis.quote?.price ?? null,
      }),
      marketAlignmentScore,
    },
    volumeScoreNote: measuredVolume.note,
  };
}

function computeConvictionScore(
  scores: TradeCandidateScores,
  penalties: number,
): number {
  const parts: Array<[number | null, number]> = [
    [scores.momentumScore, SCORE_WEIGHTS.momentum],
    [scores.relativeStrengthScore, SCORE_WEIGHTS.relativeStrength],
    [scores.volumeScore, SCORE_WEIGHTS.volume],
    [scores.catalystScore, SCORE_WEIGHTS.catalyst],
    [scores.trendScore, SCORE_WEIGHTS.trend],
    [scores.riskRewardScore, SCORE_WEIGHTS.riskReward],
    [scores.liquidityScore, SCORE_WEIGHTS.liquidity],
    [scores.marketAlignmentScore, SCORE_WEIGHTS.marketAlignment],
  ];
  let weighted = 0;
  let weight = 0;
  for (const [value, partWeight] of parts) {
    if (value == null) {
      continue;
    }
    weighted += value * partWeight;
    weight += partWeight;
  }
  if (weight === 0) {
    return clamp(Math.round(0 - penalties), 0, 100);
  }
  return clamp(Math.round((weighted / weight) * 10 - penalties), 0, 100);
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
  if (scores.relativeStrengthScore != null && scores.relativeStrengthScore >= 7) {
    strengths.push("relative strength");
  }
  if (scores.momentumScore != null && scores.momentumScore >= 7) {
    strengths.push("momentum");
  }
  if (scores.volumeScore != null && scores.volumeScore >= 7) {
    strengths.push("volume confirmation");
  }
  if (scores.catalystScore != null && scores.catalystScore >= 7) {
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

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(trimmed);
  }
  return unique;
}

function alignInvalidation(result: BestTradeCandidate): void {
  const stopLine = `Price breaks below stop at ${result.stopLoss.price} (${result.stopLoss.percentRisk}% risk)`;
  const rest = result.invalidationConditions.filter(
    (line) => !/^Price breaks below stop\b/i.test(line),
  );
  result.invalidationConditions = [stopLine, ...rest];
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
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

function tickerNewsSourceAvailable(): boolean {
  return Boolean(process.env.FINNHUB_API_KEY?.trim()) || !isYahooRateLimited();
}

async function loadCandidateNews(
  symbols: string[],
): Promise<Map<string, TickerNewsArticle[]>> {
  const news = new Map<string, TickerNewsArticle[]>();
  if (!tickerNewsSourceAvailable()) {
    for (const symbol of symbols) {
      news.set(symbol, []);
    }
    return news;
  }
  const deadline = Date.now() + NEWS_BATCH_DEADLINE_MS;
  await Promise.race([
    mapWithConcurrency(symbols, NEWS_CONCURRENCY, async (symbol) => {
      if (Date.now() >= deadline || !tickerNewsSourceAvailable()) {
        news.set(symbol, []);
        return;
      }
      const result = await withTimeout(getTickerNews(symbol, 5), NEWS_TIMEOUT_MS);
      news.set(symbol, result?.articles ?? []);
    }),
    new Promise((resolve) => setTimeout(resolve, NEWS_BATCH_DEADLINE_MS)),
  ]);
  return news;
}

interface UpcomingEarnings {
  tradingDays: number;
  date: string;
  time: "before_open" | "after_close" | "unknown";
}

async function earningsBySymbol(symbols: string[]): Promise<Map<string, UpcomingEarnings>> {
  const days = new Map<string, UpcomingEarnings>();
  const wanted = new Set(symbols);
  try {
    const calendar = await getEarningsCalendar(7);
    for (const entry of calendar.earnings) {
      const symbol = entry.symbol.toUpperCase();
      if (!wanted.has(symbol)) {
        continue;
      }
      const until = tradingDaysUntil(entry.date);
      if (until == null) {
        continue;
      }
      const existing = days.get(symbol);
      if (existing == null || until < existing.tradingDays) {
        days.set(symbol, { tradingDays: until, date: entry.date, time: entry.time });
      }
    }
  } catch (error) {
    logger.warn("[best_trades] earnings calendar failed", { error: String(error) });
  }
  return days;
}

const dailyCloseCache = new Map<string, { dateKey: string; close: number }>();

async function fetchSymbolPreviousClose(symbol: string, now: Date): Promise<number | null> {
  const todayKey = getEasternClock(now).dateKey;
  const cached = dailyCloseCache.get(symbol);
  if (cached?.dateKey === todayKey) {
    return cached.close;
  }
  const finnhub = await fetchFinnhubCandles(symbol, "1mo", "1d");
  let close = previousSessionClose(finnhub.bars, now);
  if (close == null && !isYahooRateLimited()) {
    const yahoo = await fetchYahooDailyBars(symbol, "1mo");
    close = previousSessionClose(yahoo.bars, now);
  }
  if (close != null) {
    dailyCloseCache.set(symbol, { dateKey: todayKey, close });
  }
  return close;
}

/** Previous regular-session close from the daily bars the volatility stage loads. */
async function loadDailyBarCloses(symbols: string[]): Promise<Map<string, number>> {
  const closes = new Map<string, number>();
  const deadline = Date.now() + DAILY_BAR_DEADLINE_MS;
  const now = new Date();
  await Promise.race([
    mapWithConcurrency(symbols, DAILY_BAR_CONCURRENCY, async (symbol) => {
      if (Date.now() >= deadline) {
        return;
      }
      const close = await withTimeout(fetchSymbolPreviousClose(symbol, now), DAILY_BAR_TIMEOUT_MS);
      if (close != null) {
        closes.set(symbol, close);
      }
    }),
    new Promise((resolve) => setTimeout(resolve, DAILY_BAR_DEADLINE_MS)),
  ]);
  return closes;
}

async function loadQuoteFacts(symbols: string[]): Promise<Map<string, FinvizQuoteFacts>> {
  const facts = new Map<string, FinvizQuoteFacts>();
  const deadline = Date.now() + FACTS_DEADLINE_MS;
  await Promise.race([
    mapWithConcurrency(symbols, 6, async (symbol) => {
      if (Date.now() >= deadline) {
        return;
      }
      const result = await withTimeout(fetchFinvizQuoteFacts(symbol), FACTS_TIMEOUT_MS);
      if (result) {
        facts.set(symbol, result);
      }
    }),
    new Promise((resolve) => setTimeout(resolve, FACTS_DEADLINE_MS)),
  ]);
  return facts;
}

function applyPrefetchedFacts(
  results: BestTradeCandidate[],
  facts: Map<string, FinvizQuoteFacts>,
): void {
  for (const result of results) {
    const fact = facts.get(result.symbol);
    const percent = fact?.atrPercent;
    if (result.catalysts.length === 0 && fact) {
      const news = catalystFromArticles(
        fact.articles.map((article) => ({ ...article, source: "Finviz" })),
        new Date(),
        {
          symbol: result.symbol,
          companyName: result.companyName,
        },
      );
      if (news.catalysts.length > 0) {
        const previous = result.scores.catalystScore ?? 2;
        result.catalysts = news.catalysts;
        result.catalystSentiment = news.catalystSentiment;
        result.catalystSource = news.catalystSource;
        result.scores = { ...result.scores, catalystScore: news.catalystScore };
        const bump = Math.round((news.catalystScore - previous) * SCORE_WEIGHTS.catalyst * 10);
        result.convictionScore = clamp(result.convictionScore + bump, 0, 100);
        result.whyThisTrade = buildWhyThisTrade(
          result.symbol,
          result.scores,
          result.setupType,
          result.convictionScore,
        );
        const extended = result.risks.some((risk) => risk.startsWith("Extended move:"));
        const weak = result.risks.some((risk) => risk.startsWith("Weak market:"));
        if (
          result.suggestedAction === "buy_watch" ||
          result.suggestedAction === "wait_for_trigger" ||
          result.suggestedAction === "avoid"
        ) {
          result.suggestedAction = guardSuggestedAction({
            action: determineBestTradeAction(result.convictionScore, result.setupType, false),
            extended,
            weakMarket: weak,
            defensive: DEFENSIVE_SYMBOLS.has(result.symbol),
          });
        }
      }
    }

    if (percent != null && Number.isFinite(percent)) {
      const levels = stopsFromVolatility({
        entryLow: result.entryZone.low,
        entryHigh: result.entryZone.high,
        atrPercent: percent,
      });
      result.stopLoss = levels.stopLoss;
      result.profitTargets = levels.profitTargets;
      result.riskReward = levels.riskReward;
    }
    alignInvalidation(result);
    result.risks = uniqueStrings(result.risks);
    tightenGapResult(result);
  }
}

/** A later catalyst bump cannot undo a gap cap or turn a chase into buy_watch. */
function tightenGapResult(result: BestTradeCandidate): void {
  if (result.dataQuality === "suspect") {
    result.convictionScore = Math.min(result.convictionScore, 40);
    result.bias = "neutral";
    result.scores = { ...result.scores, momentumScore: null, trendScore: null };
    if (result.scoreInputs) {
      result.scoreInputs = { ...result.scoreInputs, changePct: null };
    }
    if (result.suggestedAction !== "avoid") {
      result.suggestedAction = "wait_for_trigger";
    }
    if (!result.risks.includes(INCONSISTENT_PRICE_RISK)) {
      result.risks.unshift(INCONSISTENT_PRICE_RISK);
    }
    return;
  }
  if (result.setupType === "gap_chase") {
    result.convictionScore = Math.min(result.convictionScore, 40);
    result.suggestedAction = "avoid";
    return;
  }
  const extended = result.risks.find((risk) => risk.startsWith("Extended move:"));
  const match = extended ? /Extended move: \+([\d.]+)%/.exec(extended) : null;
  const percent = match ? Number(match[1]) : null;
  if (percent != null && percent >= 25) {
    result.convictionScore = Math.min(result.convictionScore, 40);
    result.suggestedAction = "avoid";
    result.setupType = "gap_chase";
    return;
  }
  if (percent != null && percent >= 15) {
    result.convictionScore = Math.min(result.convictionScore, 50);
  }
  if (percent != null && percent >= 8 && result.suggestedAction === "buy_watch") {
    result.suggestedAction = "wait_for_trigger";
  }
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
    if (CONTEXT_ONLY_SYMBOLS.has(symbol) || selected.length >= cap || seen.has(symbol)) {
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
  articles: TickerNewsArticle[];
  earnings: UpcomingEarnings | null;
  facts?: FinvizQuoteFacts | null;
  /** Close of the last completed daily bar. Null when those bars were unavailable. */
  dailyBarClose?: number | null;
  /** Compare this displayed change with the previous call and a second source. */
  auditBaseline?: boolean;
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

  const news = catalystFromArticles(input.articles, new Date(), {
    symbol: input.analysis.symbol,
    companyName: input.analysis.quote?.shortName ?? null,
  });
  const rawChange = sessionMoveForScore(input.analysis);
  const priorBaseline = input.auditBaseline ? trustedBaseline(input.analysis.symbol) : null;
  const recentListing =
    listedWithinDays(input.facts?.ipoDate, new Date(), 30) ||
    (input.facts != null && input.facts.twentyDayReturn == null);
  let listingApplied = false;
  let resolvedChange = rawChange;
  let baselineQuality: "ok" | "suspect" | undefined;
  let baselineReason: string | null = null;
  if (input.auditBaseline && setup.currentPrice != null) {
    const quote = input.analysis.quote;
    const closes: Record<string, number> = { ...rememberedSourceCloses(quote) };
    const putClose = (source: string | null | undefined, close: number | null | undefined) => {
      if (!source || close == null || !(close > 0) || closes[source] != null) {
        return;
      }
      closes[source] = close;
    };
    putClose(quote?.source, quote?.previousClose);
    putClose(alternateBaseline(quote)?.source, alternateBaseline(quote)?.previousClose);
    putClose(priorBaseline?.source ?? "previous-call", priorBaseline?.previousClose);
    putClose("signal", input.analysis.signal.previousClose);
    const premarketReference = input.analysis.signal.premarketChangePercent;
    const referenceChange =
      priorBaseline?.changePercent ??
      (premarketReference != null && premarketReference !== rawChange ? premarketReference : null);
    const chosen = selectPriceBaseline({
      symbol: input.analysis.symbol,
      price: setup.currentPrice,
      candidates: closes,
      referenceChangePercent: referenceChange,
      recentListing,
      dailyBarClose: input.dailyBarClose,
    });
    listingApplied = true;
    baselineQuality = chosen.dataQuality;
    baselineReason = chosen.dataQualityReason;
    resolvedChange = chosen.changePercent;
    if (chosen.dataQuality === "ok" && chosen.changePercent != null && chosen.previousClose != null) {
      rememberTrustedBaseline(input.analysis.symbol, {
        source: chosen.source,
        price: setup.currentPrice,
        previousClose: chosen.previousClose,
        changePercent: chosen.changePercent,
      });
    }
  }
  const scored = computeSubScores({
    analysis: input.analysis,
    market: input.market,
    setup,
    catalystScore: news.catalystScore,
    facts: input.facts,
    sessionMove: resolvedChange,
    sessionMoveProvided: listingApplied,
  });
  const scores = scored.scores;
  const volumeScoreNote = scored.volumeScoreNote;
  if (baselineQuality === "suspect") {
    scores.momentumScore = null;
    scores.trendScore = null;
  }

  let penalties = 0;
  if (input.marketCondition === "choppy") {
    penalties += 12;
  } else if (input.marketCondition === "riskOff") {
    penalties += 18;
  }
  if (
    isLeveragedEtf(input.analysis.symbol) &&
    scores.momentumScore != null &&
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

  const earnings = input.earnings;
  const earningsSoon = earnings != null && earnings.tradingDays <= 3;
  if (earningsSoon) {
    convictionScore = clamp(convictionScore - 10, 0, 100);
  }

  const premarketChangePercent = listingApplied
    ? null
    : (input.analysis.signal.premarketChangePercent ?? null);
  const sessionChangePercent = listingApplied
    ? resolvedChange
    : (input.analysis.signal.sessionChangePercent ?? input.analysis.signal.changePercent ?? null);
  const changePercent = listingApplied ? resolvedChange : rawChange;
  const gapDown = isGapDown({
    usingPriorSession: symbolIsPriorSession,
    premarketChangePercent,
  });
  const rawSetup = classifySetupType({
    symbol: input.analysis.symbol,
    changePercent,
    signal: input.analysis.signal,
    relativeStrengthScore: setup.relativeStrengthScore,
    marketBias: input.market.marketBias,
  });
  const preliminarySetup = gapDown ? "avoid" : mapSetupType(rawSetup, changePercent);
  const isHeld = input.heldSymbols.has(input.analysis.symbol);
  const weak = isWeakMarket(input.market.nasdaqFuturesChange, input.marketCondition);
  const defensive = DEFENSIVE_SYMBOLS.has(input.analysis.symbol);
  const preliminaryAction = guardSuggestedAction({
    action: determineBestTradeAction(convictionScore, preliminarySetup, isHeld),
    extended: false,
    weakMarket: weak,
    defensive,
  });
  const displayedFromPremarket =
    !symbolIsPriorSession && input.analysis.signal.premarketChangePercent != null;
  const baselineReview = input.auditBaseline && !listingApplied
    ? reviewDisplayedChange({
        symbol: input.analysis.symbol,
        current: baselineFromPrint({
          source: displayedFromPremarket
            ? "premarket"
            : (input.analysis.quote?.source ?? null),
          price: setup.currentPrice,
          changePercent,
          previousClose:
            input.analysis.quote?.previousClose ?? input.analysis.signal.previousClose ?? null,
        }),
        alternate: alternateBaseline(input.analysis.quote),
        commit: true,
      })
    : null;
  const priceSuspect =
    baselineQuality === "suspect" ||
    (listingApplied && resolvedChange == null) ||
    baselineReview?.suspect === true;
  const disciplined = priceSuspect
    ? {
        convictionScore,
        suggestedAction: preliminaryAction,
        setupType: preliminarySetup,
        extendedMove: null,
      }
    : applyGapDiscipline({
        convictionScore,
        suggestedAction: preliminaryAction,
        setupType: preliminarySetup,
        premarketChangePercent,
        sessionChangePercent,
      });
  convictionScore = priceSuspect
    ? Math.min(disciplined.convictionScore, 40)
    : disciplined.convictionScore;
  const setupType = disciplined.setupType;
  let suggestedAction = disciplined.suggestedAction;
  if (symbolIsPriorSession && suggestedAction === "buy_watch") {
    suggestedAction = "wait_for_trigger";
  }
  if (priceSuspect && suggestedAction !== "avoid") {
    suggestedAction = "wait_for_trigger";
  }

  const priorityRisks: string[] = [];
  if (priceSuspect) {
    priorityRisks.push(INCONSISTENT_PRICE_RISK);
  }
  if (disciplined.extendedMove != null) {
    priorityRisks.push(extendedMoveRisk(disciplined.extendedMove));
  }
  if (weak && !defensive) {
    const text = weakMarketRisk({
      nasdaqFuturesChange: input.market.nasdaqFuturesChange,
      marketCondition: input.marketCondition,
    });
    if (text) {
      priorityRisks.push(text);
    }
  }
  if (earningsSoon && earnings != null) {
    priorityRisks.push(
      earningsRiskText(earnings.tradingDays, { date: earnings.date, time: earnings.time }),
    );
  }

  return {
    rank: 0,
    symbol: input.analysis.symbol,
    companyName: input.analysis.quote?.shortName ?? null,
    currentPrice: setup.currentPrice,
    bias: priceSuspect ? "neutral" : setup.bias,
    setupType,
    convictionScore,
    suggestedAction,
    entryZone: setup.entryZone,
    stopLoss: setup.stopLoss,
    profitTargets: setup.profitTargets,
    riskReward: setup.riskReward,
    scores: priceSuspect ? { ...scores, momentumScore: null, trendScore: null } : scores,
    catalysts: news.catalysts,
    catalystSentiment: news.catalystSentiment,
    catalystSource: news.catalystSource,
    earningsWithin3Days: earningsSoon,
    ...(baselineQuality ? { dataQuality: baselineQuality } : {}),
    ...(priceSuspect && baselineReason ? { dataQualityReason: baselineReason } : {}),
    volumeScoreNote,
    scoreInputs: {
      changePct: changePercent,
      atrPct: input.facts?.atrPercent ?? null,
      ret5d: input.facts?.fiveDayReturn ?? null,
      ret20d: input.facts?.twentyDayReturn ?? null,
    },
    risks: uniqueStrings([
      ...priorityRisks,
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
    ]),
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

function applyPremarketPrints(
  analyses: Map<string, SymbolAnalysisInput>,
  batch: PremarketQuoteBatch,
  market: MarketAnalysisBundle,
): void {
  for (const symbol of batch.requested) {
    const nasdaq = batch.quotes.get(symbol);
    const analysis = analyses.get(symbol);
    if (!analysis || nasdaq?.preMarketPrice == null || nasdaq.preMarketPrice <= 0) {
      continue;
    }
    const quote = analysis.quote
      ? {
          ...analysis.quote,
          preMarketPrice: nasdaq.preMarketPrice,
          preMarketChangePercent: nasdaq.preMarketChangePercent,
          volume: nasdaq.volume ?? analysis.quote.volume,
          shortName: analysis.quote.shortName ?? nasdaq.shortName,
          providerTimestamps: {
            ...analysis.quote.providerTimestamps,
            ...nasdaq.providerTimestamps,
          },
        }
      : nasdaq;
    const signal = scoreWatchlistSymbol({
      symbol,
      quote,
      finvizLists: analysis.finvizLists,
      headline: null,
      marketBias: market.marketBias,
      semiconductorStrength: market.semiconductorStrength,
      nasdaqFuturesChange: market.nasdaqFuturesChange,
    });
    analyses.set(symbol, { ...analysis, quote, signal });
  }
}

function scoreSymbolList(input: {
  symbols: string[];
  symbolAnalyses: Map<string, SymbolAnalysisInput>;
  market: MarketAnalysisBundle;
  marketCondition: ReturnType<typeof classifyMarketCondition>;
  riskTolerance: RiskTolerance;
  timeframe: TradeTimeframe;
  heldSymbols: Set<string>;
  newsBySymbol: Map<string, TickerNewsArticle[]>;
  earningsBySymbol: Map<string, UpcomingEarnings>;
  facts: Map<string, FinvizQuoteFacts>;
  dailyCloses?: Map<string, number>;
  auditBaseline?: boolean;
}): BestTradeCandidate[] {
  const scored: BestTradeCandidate[] = [];
  for (const symbol of input.symbols) {
    const analysis = input.symbolAnalyses.get(symbol);
    if (!analysis) {
      continue;
    }
    const candidate = scoreCandidate({
      analysis,
      market: input.market,
      marketCondition: input.marketCondition,
      riskTolerance: input.riskTolerance,
      timeframe: input.timeframe,
      heldSymbols: input.heldSymbols,
      articles: input.newsBySymbol.get(symbol) ?? [],
      earnings: input.earningsBySymbol.get(symbol) ?? null,
      facts: input.facts.get(symbol) ?? null,
      dailyBarClose: input.dailyCloses?.get(symbol) ?? null,
      auditBaseline: input.auditBaseline,
    });
    if (candidate) {
      scored.push(candidate);
    }
  }
  scored.sort((left, right) => right.convictionScore - left.convictionScore);
  return scored;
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
  if (fresh && Date.now() - fresh.storedAt < fresh.ttlMs) {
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
    const stageDurations: Array<{
      stage: string;
      durationMs: number;
      cacheHits?: number;
      cacheMisses?: number;
      p50Ms?: number | null;
      maxMs?: number | null;
      timeouts?: number;
    }> = [];
    const universeStarted = Date.now();
    const universe = await buildCandidateUniverse({
      symbols: input.symbols,
      sourceWarnings,
    });
    const portfolio = input.accountContext
      ? portfolioFromAccountContext(input.accountContext)
      : null;
    const heldSymbols = new Set(
      portfolio?.equityPositions.map((position) => position.symbol.toUpperCase()) ?? [],
    );
    const symbols = [...new Set([...universe.symbols, ...heldSymbols])].filter(
      (symbol) => Boolean(input.symbols?.length) || !CONTEXT_ONLY_SYMBOLS.has(symbol),
    );
    stageDurations.push({ stage: "universe", durationMs: Date.now() - universeStarted });
    logger.info("[best_trades] stage", {
      stage: "universe",
      durationMs: stageDurations.at(-1)!.durationMs,
      symbols: symbols.length,
    });

    stage = "trading_context";
    const contextStarted = Date.now();
    const newsStarted = Date.now();
    const volatilityStarted = Date.now();
    const premarketPass = detectMarketSession() === "premarket";
    const contextPromise = loadTradingContext(symbols, {
      quotes: {
        finvizSnapshot: universe.finviz?.data ?? null,
        deadlineAt,
        concurrency: premarketPass ? PREMARKET_OVERLAY_LIMIT : QUOTE_CONCURRENCY,
        perCallTimeoutMs: premarketPass ? 1_000 : QUOTE_TIMEOUT_MS,
        skipCorroboration: true,
        skipPremarket: premarketPass,
      },
    }).then((value) => ({ value, durationMs: Date.now() - contextStarted }));
    const newsPromise = Promise.all([
      loadCandidateNews(symbols),
      earningsBySymbol(symbols),
    ]).then((value) => ({ value, durationMs: Date.now() - newsStarted }));
    const volatilityPromise = Promise.all([
      loadQuoteFacts(symbols),
      loadDailyBarCloses(symbols),
    ]).then(([facts, dailyCloses]) => ({
      facts,
      dailyCloses,
      durationMs: Date.now() - volatilityStarted,
    }));
    const contextTimed = await contextPromise;
    const { market, symbolAnalyses, warnings, stages: contextStages } = contextTimed.value;
    const quoteStage = contextStages.find((item) => item.stage === "context_quotes");
    stageDurations.push({
      stage: "trading_context",
      durationMs: Math.max(0, contextTimed.durationMs - (quoteStage?.durationMs ?? 0)),
    });
    stageDurations.push(...contextStages);
    logger.info("[best_trades] stage", {
      stage: "trading_context",
      durationMs: stageDurations.find((item) => item.stage === "trading_context")?.durationMs ?? 0,
      analyses: symbolAnalyses.size,
    });
    sourceWarnings.push(...warnings, ...market.warnings);

    const marketSession = detectMarketSession();
    const marketCondition = classifyMarketCondition({
      marketBias: market.marketBias,
      breadth: market.breadth,
      nasdaqFuturesChange: market.nasdaqFuturesChange,
    });
    let overlay: PremarketQuoteBatch | null = null;
    if (premarketPass) {
      const ranked = scoreSymbolList({
        symbols,
        symbolAnalyses,
        market,
        marketCondition,
        riskTolerance,
        timeframe,
        heldSymbols,
        newsBySymbol: new Map(),
        earningsBySymbol: new Map(),
        facts: new Map(),
      });
      const selected = ranked
        .map((row) => row.symbol)
        .filter((symbol) => !CONTEXT_ONLY_SYMBOLS.has(symbol))
        .slice(0, PREMARKET_OVERLAY_LIMIT);
      for (const symbol of symbols) {
        if (selected.length >= PREMARKET_OVERLAY_LIMIT) {
          break;
        }
        if (CONTEXT_ONLY_SYMBOLS.has(symbol) || selected.includes(symbol)) {
          continue;
        }
        selected.push(symbol);
      }
      for (const symbol of heldSymbols) {
        if (symbolAnalyses.has(symbol) && !selected.includes(symbol)) {
          selected.push(symbol);
        }
      }
      stage = "premarket_overlay";
      overlay = await getPremarketQuotes(selected);
      applyPremarketPrints(symbolAnalyses, overlay, market);
      if (overlay.missing.length > 0) {
        sourceWarnings.push(
          `Premarket overlay kept ${overlay.missing.length} of ${overlay.requested.length} symbols on the prior session: ${overlay.missing.join(", ")}.`,
        );
      }
      stageDurations.push({
        stage: "premarket_overlay",
        durationMs: overlay.durationMs,
        cacheHits: overlay.cacheHits,
        cacheMisses: overlay.cacheMisses,
        p50Ms: overlay.p50Ms,
        maxMs: overlay.maxMs,
        timeouts: overlay.timeouts,
      });
      logger.info("[best_trades] stage", {
        stage: "premarket_overlay",
        durationMs: overlay.durationMs,
        requested: overlay.requested.length,
        resolved: overlay.quotes.size,
        cacheHits: overlay.cacheHits,
        cacheMisses: overlay.cacheMisses,
        p50Ms: overlay.p50Ms,
        maxMs: overlay.maxMs,
        timeouts: overlay.timeouts,
      });
    }

    const [newsTimed, volatilityTimed] = await Promise.all([newsPromise, volatilityPromise]);
    const [newsBySymbol, earningsBySymbolMap] = newsTimed.value;
    stageDurations.push({ stage: "candidate_news", durationMs: newsTimed.durationMs });
    stageDurations.push({ stage: "volatility", durationMs: volatilityTimed.durationMs });

    const budgetHit = Date.now() >= deadlineAt;
    const skipped = sourceWarnings.filter((warning) =>
      /time budget|timed out/i.test(warning),
    );
    if (budgetHit && skipped.length === 0) {
      sourceWarnings.push(
        "Stopped after the 20s time budget. Returning candidates scored so far.",
      );
    }

    const actionWindow = classifyActionWindow(marketCondition, marketSession);

    stage = "scoring";
    const scoringStarted = Date.now();
    const scored = scoreSymbolList({
      symbols,
      symbolAnalyses,
      market,
      marketCondition,
      riskTolerance,
      timeframe,
      heldSymbols,
      newsBySymbol,
      earningsBySymbol: earningsBySymbolMap,
      facts: volatilityTimed.facts,
      dailyCloses: volatilityTimed.dailyCloses,
      auditBaseline: true,
    });
    applyPrefetchedFacts(scored, volatilityTimed.facts);
    scored.sort((left, right) => {
      if (premarketPass && left.usingPriorSession !== right.usingPriorSession) {
        return left.usingPriorSession ? 1 : -1;
      }
      if (right.convictionScore !== left.convictionScore) {
        return right.convictionScore - left.convictionScore;
      }
      return (left.setupType === "gap_chase" ? 1 : 0) - (right.setupType === "gap_chase" ? 1 : 0);
    });
    const results = scored.slice(0, maxResults).map((item, index) => ({
      ...item,
      rank: index + 1,
    }));
    stageDurations.push({ stage: "scoring", durationMs: Date.now() - scoringStarted });
    logger.info("[best_trades] stage", {
      stage: "scoring",
      durationMs: stageDurations.at(-1)!.durationMs,
      scored: scored.length,
    });

    stage = "response";
    const responseStarted = Date.now();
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

    const degraded =
      detectMarketSession() === "premarket" && results.some((row) => row.usingPriorSession);
    const stored = {
      data: response,
      storedAt: Date.now(),
      ttlMs: degraded ? DEGRADED_CACHE_TTL_MS : CACHE_TTL.MARKET_DATA_MS,
    };
    freshResults.set(cacheKey, stored);
    if (!degraded) {
      lastGoodResults.set(cacheKey, stored);
    }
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
