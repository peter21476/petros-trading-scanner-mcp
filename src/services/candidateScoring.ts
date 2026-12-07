import type { OhlcvBar } from "../types/marketResearch.js";
import type { BestTradeSuggestedAction } from "../types/trading.js";
import type { MarketSession } from "../utils/marketSession.js";

/** Defensive sector ETFs. Other names are treated as non-defensive. */
export const DEFENSIVE_SYMBOLS = new Set(["XLP", "XLU", "XLV", "XLRE"]);

export function atrPercent(bars: OhlcvBar[], period = 14): number | null {
  const usable = bars.filter((bar) => bar.high > 0 && bar.low > 0 && bar.close > 0);
  if (usable.length < 2) {
    return null;
  }
  const ranges: number[] = [];
  for (let index = 1; index < usable.length; index += 1) {
    const previousClose = usable[index - 1]!.close;
    const bar = usable[index]!;
    const trueRange = Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - previousClose),
      Math.abs(bar.low - previousClose),
    );
    ranges.push((trueRange / bar.close) * 100);
  }
  const window = ranges.slice(-period);
  if (window.length === 0) {
    return null;
  }
  return window.reduce((sum, value) => sum + value, 0) / window.length;
}

function ageHours(publishedAt: string, now: Date): number | null {
  const published = Date.parse(publishedAt);
  if (!Number.isFinite(published)) {
    return null;
  }
  return (now.getTime() - published) / 3_600_000;
}

function formatAge(hours: number): string {
  if (hours < 1) {
    return `${Math.max(1, Math.round(hours * 60))}m ago`;
  }
  if (hours < 48) {
    return `${Math.round(hours)}h ago`;
  }
  return `${Math.round(hours / 24)}d ago`;
}

const GENERIC_COMPANY_WORDS = new Set([
  "inc",
  "corp",
  "corporation",
  "ltd",
  "llc",
  "plc",
  "company",
  "holdings",
  "group",
  "class",
  "common",
  "stock",
  "the",
]);

export function companyNameToken(companyName: string | null | undefined): string | null {
  if (!companyName) {
    return null;
  }
  const token = companyName
    .replace(/[,.]/g, " ")
    .split(/\s+/)
    .find((word) => word.length >= 4 && !GENERIC_COMPANY_WORDS.has(word.toLowerCase()));
  return token ?? null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A headline counts only when the title names the ticker or the company. */
export function headlineMatchesSymbol(
  headline: string,
  symbol: string,
  companyName?: string | null,
): boolean {
  if (symbol.length >= 2 && new RegExp(`\\b${escapeRegExp(symbol)}\\b`, "i").test(headline)) {
    return true;
  }
  const token = companyNameToken(companyName);
  if (!token) {
    return false;
  }
  return new RegExp(`\\b${escapeRegExp(token)}\\b`, "i").test(headline);
}

/**
 * Catalyst text is the newest relevant headline and its age.
 * No matching article means a low score and an empty list.
 */
export function catalystFromArticles(
  articles: Array<{ headline: string; publishedAt: string }>,
  now = new Date(),
  subject?: { symbol: string; companyName?: string | null },
): { catalystScore: number; catalysts: string[] } {
  const dated = articles
    .map((article) => ({
      headline: article.headline.trim(),
      hours: ageHours(article.publishedAt, now),
    }))
    .filter(
      (article): article is { headline: string; hours: number } =>
        article.headline.length > 0 &&
        article.hours != null &&
        article.hours >= 0 &&
        (subject == null ||
          headlineMatchesSymbol(article.headline, subject.symbol, subject.companyName)),
    )
    .sort((left, right) => left.hours - right.hours);

  const top = dated[0];
  if (!top) {
    return { catalystScore: 2, catalysts: [] };
  }

  const catalystScore = top.hours < 12 ? 8 : top.hours < 48 ? 5 : 2;
  return {
    catalystScore,
    catalysts: [`${top.headline.slice(0, 100)} (${formatAge(top.hours)})`],
  };
}

/** Upside premarket or session move above 8%. Down moves are not treated as a chase. */
export function extendedMovePercent(input: {
  premarketChangePercent: number | null;
  sessionChangePercent: number | null;
}): number | null {
  const candidates = [input.premarketChangePercent, input.sessionChangePercent].filter(
    (value): value is number => value != null && value >= 8,
  );
  if (candidates.length === 0) {
    return null;
  }
  return Math.max(...candidates);
}

/**
 * Long-setup momentum, 0–10. Five is a flat tape.
 *
 * sessionMove is the premarket percent change when the quote is live
 * (usingPriorSession false). Otherwise it is the prior-session change.
 * trendMove, when any input exists, is the average of the 5-day return,
 * the 20-day return, and the percent distance of price from the 20-day average.
 * combined = sessionMove when trendMove is missing, otherwise
 * 0.6 * sessionMove + 0.4 * trendMove.
 * The score scales combined from -8% (0) through 0% (5) to +8% (10).
 * A negative session move is capped below 5, so a falling stock cannot
 * post a high momentum score for a long setup.
 */
export function momentumScoreFromMoves(input: {
  sessionMove: number | null;
  fiveDayReturn?: number | null;
  twentyDayReturn?: number | null;
  priceVsMa20?: number | null;
}): number | null {
  if (input.sessionMove == null || !Number.isFinite(input.sessionMove)) {
    return null;
  }
  const trendParts = [input.fiveDayReturn, input.twentyDayReturn, input.priceVsMa20].filter(
    (value): value is number => value != null && Number.isFinite(value),
  );
  const trendMove =
    trendParts.length === 0
      ? null
      : trendParts.reduce((sum, value) => sum + value, 0) / trendParts.length;
  const combined =
    trendMove == null ? input.sessionMove : input.sessionMove * 0.6 + trendMove * 0.4;
  const clamped = Math.max(-8, Math.min(8, combined));
  let score = Number((((clamped + 8) / 16) * 10).toFixed(1));
  if (input.sessionMove < 0) {
    score = Math.min(score, 4.9);
  }
  return score;
}

/** A live premarket drop of 3% or more. A prior-session decline is not a gap. */
export function isGapDown(input: {
  usingPriorSession: boolean;
  premarketChangePercent: number | null;
}): boolean {
  return (
    !input.usingPriorSession &&
    input.premarketChangePercent != null &&
    input.premarketChangePercent <= -3
  );
}

/**
 * Liquidity is the 30-day average share volume and its dollar value
 * (average volume × price). It does not use the premarket print.
 * Missing average volume is null, not zero.
 * About 1e6 shares or $20M scores 5; about 1e7 shares or $200M scores 8.
 */
export function liquidityScoreFromAverage(input: {
  averageVolume: number | null;
  price: number | null;
}): number | null {
  const shares = input.averageVolume;
  if (shares == null || !Number.isFinite(shares) || shares <= 0) {
    return null;
  }
  const shareScore = scaleLog(shares, 5, 7.5);
  if (input.price == null || !Number.isFinite(input.price) || input.price <= 0) {
    return shareScore;
  }
  const dollarScore = scaleLog(shares * input.price, 6, 9);
  return Number(((shareScore + dollarScore) / 2).toFixed(1));
}

/**
 * volumeScore compares the current print with the slice of average daily
 * volume expected by this clock time. Premarket (4:00–9:30 ET) is about 8%
 * of the daily average by the open, scaled by how much of that window has
 * elapsed. A ratio of 1 scores 5. Missing average volume or print volume
 * is null, not zero.
 */
export function volumeScoreTimeAdjusted(input: {
  printVolume: number | null;
  averageVolume: number | null;
  /** Minutes since midnight in America/New_York. */
  easternMinutes: number;
  session: MarketSession;
}): number | null {
  const print = input.printVolume;
  const average = input.averageVolume;
  if (
    print == null ||
    average == null ||
    !Number.isFinite(print) ||
    !Number.isFinite(average) ||
    print <= 0 ||
    average <= 0
  ) {
    return null;
  }
  const fraction = expectedVolumeFraction(input.session, input.easternMinutes);
  const ratio = print / (average * fraction);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return null;
  }
  return scaleLog(ratio, -1, 1);
}

function expectedVolumeFraction(session: MarketSession, easternMinutes: number): number {
  if (session === "premarket") {
    const elapsed = Math.min(330, Math.max(0, easternMinutes - 4 * 60));
    return Math.max(0.01, (elapsed / 330) * 0.08);
  }
  if (session === "regular") {
    const elapsed = Math.min(390, Math.max(0, easternMinutes - (9 * 60 + 30)));
    return Math.max(0.05, elapsed / 390);
  }
  return 1;
}

function scaleLog(value: number, minLog: number, maxLog: number): number {
  const scaled = ((Math.log10(value) - minLog) / (maxLog - minLog)) * 10;
  return Number(Math.max(0, Math.min(10, scaled)).toFixed(1));
}

/** About 10 points at 8%, rising to 20 at 15% or more. */
export function chasePenalty(changePercent: number): number {
  if (changePercent < 8) {
    return 0;
  }
  if (changePercent >= 15) {
    return 20;
  }
  return Math.round(10 + ((changePercent - 8) / 7) * 10);
}

export function extendedMoveRisk(changePercent: number): string {
  return `Extended move: +${changePercent.toFixed(1)}% — chasing risk`;
}

export function isWeakMarket(
  nasdaqFuturesChange: number | null,
  marketCondition: string,
): boolean {
  return (
    (nasdaqFuturesChange != null && nasdaqFuturesChange < -1) ||
    marketCondition === "trendingDown"
  );
}

export function weakMarketRisk(input: {
  nasdaqFuturesChange: number | null;
  marketCondition: string;
}): string | null {
  const futuresWeak = input.nasdaqFuturesChange != null && input.nasdaqFuturesChange < -1;
  const trendWeak = input.marketCondition === "trendingDown";
  if (!futuresWeak && !trendWeak) {
    return null;
  }
  if (futuresWeak && trendWeak) {
    return `Weak market: Nasdaq 100 futures down ${Math.abs(input.nasdaqFuturesChange!).toFixed(1)}% and trending down — waiting for a trigger`;
  }
  if (futuresWeak) {
    return `Weak market: Nasdaq 100 futures down ${Math.abs(input.nasdaqFuturesChange!).toFixed(1)}% — waiting for a trigger`;
  }
  return "Weak market: trending down — waiting for a trigger";
}

export function earningsRiskText(tradingDays: number): string {
  return `Earnings in ${tradingDays} day${tradingDays === 1 ? "" : "s"}`;
}

export function guardSuggestedAction(input: {
  action: BestTradeSuggestedAction;
  extended: boolean;
  weakMarket: boolean;
  defensive: boolean;
}): BestTradeSuggestedAction {
  if (input.action !== "buy_watch") {
    return input.action;
  }
  if (input.extended) {
    return "wait_for_trigger";
  }
  if (input.weakMarket && !input.defensive) {
    return "wait_for_trigger";
  }
  return input.action;
}
