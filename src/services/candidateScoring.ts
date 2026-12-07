import type { OhlcvBar } from "../types/marketResearch.js";
import type { BestTradeSuggestedAction, SetupType } from "../types/trading.js";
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

/**
 * Names that do not appear in the ticker. A headline must contain one of
 * these, or the ticker, as a whole word. A source tag is not enough.
 */
export const COMPANY_ALIASES: Record<string, readonly string[]> = {
  GOOGL: ["Alphabet", "Google"],
  GOOG: ["Alphabet", "Google"],
  META: ["Meta"],
  ANT: ["Anthropic"],
  AMZN: ["Amazon"],
};

function containsWholeWord(headline: string, word: string): boolean {
  if (word.length < 2) {
    return false;
  }
  return new RegExp(`\\b${escapeRegExp(word)}\\b`, "i").test(headline);
}

/**
 * Market roundups and mover lists are never a symbol catalyst, even when
 * the title also names a ticker.
 */
export function isMarketRoundupHeadline(headline: string): boolean {
  const text = headline.toLowerCase();
  if (
    text.includes("stock market today") ||
    text.includes("premarket movers") ||
    text.includes("gainers and losers") ||
    text.includes("magnificent 7") ||
    text.includes("magnificent seven") ||
    /\bfutures\b/.test(text)
  ) {
    return true;
  }
  const indexMentions = [/\bdow\b/, /s\s*&\s*p/, /\bnasdaq\b/].filter((pattern) =>
    pattern.test(text),
  ).length;
  return indexMentions >= 2;
}

/** A headline counts only when the title names the ticker or the company. */
export function headlineMatchesSymbol(
  headline: string,
  symbol: string,
  companyName?: string | null,
): boolean {
  if (isMarketRoundupHeadline(headline)) {
    return false;
  }
  const names = [symbol, ...(COMPANY_ALIASES[symbol.toUpperCase()] ?? [])];
  const token = companyNameToken(companyName);
  if (token) {
    names.push(token);
  }
  return names.some((name) => containsWholeWord(headline, name));
}

const SEVERE_NEGATIVE_PHRASES = [
  "investigation",
  "filing delay",
  "credit tightens",
  "probe",
  "lawsuit",
];
const MILD_NEGATIVE_PHRASES = [
  "downgrade",
  "miss",
  "cut",
  "cuts",
  "worst week",
  "slump",
  "plunge",
  "selloff",
  "sell-off",
  "tumble",
  "slides",
  "crash",
  "warning",
  "recall",
  "short report",
  "falls",
  "drops",
];
const POSITIVE_PHRASES = [
  "upgrade",
  "beat",
  "wins",
  "contract",
  "approval",
  "jumps",
  "surges",
  "soars",
  "record",
  "raises guidance",
  "tops estimates",
];

export type CatalystSentiment = "positive" | "neutral" | "negative";

/**
 * Long-setup catalyst tone from the title alone.
 * Positive (upgrade, beat, wins, contract, approval, jumps, surges, soars,
 * record, raises guidance, tops estimates) scores 8.
 * Neutral scores 5.
 * A severe negative phrase (investigation, probe, lawsuit, filing delay,
 * credit tightens) scores 1. A milder one (downgrade, miss, cut, cuts,
 * worst week, slump, plunge, selloff, crash, warning, recall, short report,
 * falls, drops) scores 2.
 * Any negative phrase wins over a positive one.
 */
export function classifyCatalystSentiment(headline: string): {
  sentiment: CatalystSentiment;
  score: number;
} {
  const severe = SEVERE_NEGATIVE_PHRASES.some((phrase) => containsWholeWord(headline, phrase));
  const mild = MILD_NEGATIVE_PHRASES.some((phrase) => containsWholeWord(headline, phrase));
  if (severe) {
    return { sentiment: "negative", score: 1 };
  }
  if (mild) {
    return { sentiment: "negative", score: 2 };
  }
  if (POSITIVE_PHRASES.some((phrase) => containsWholeWord(headline, phrase))) {
    return { sentiment: "positive", score: 8 };
  }
  return { sentiment: "neutral", score: 5 };
}

export interface CatalystReading {
  catalystScore: number;
  catalysts: string[];
  catalystSentiment: CatalystSentiment | null;
  catalystSource: string | null;
}

/**
 * Catalyst text is the newest headline that names this symbol, plus its age.
 * The same headline is kept only for symbols named in the title.
 * No matching article means a low score and an empty list.
 */
export function catalystFromArticles(
  articles: Array<{ headline: string; publishedAt: string; source?: string | null }>,
  now = new Date(),
  subject?: { symbol: string; companyName?: string | null },
): CatalystReading {
  const dated = articles
    .map((article) => ({
      headline: article.headline.trim(),
      hours: ageHours(article.publishedAt, now),
      source: article.source ?? null,
    }))
    .filter(
      (article): article is { headline: string; hours: number; source: string | null } =>
        article.headline.length > 0 &&
        article.hours != null &&
        article.hours >= 0 &&
        (subject == null
          ? !isMarketRoundupHeadline(article.headline)
          : headlineMatchesSymbol(article.headline, subject.symbol, subject.companyName)),
    )
    .sort((left, right) => left.hours - right.hours);

  const top = dated[0];
  if (!top) {
    return { catalystScore: 2, catalysts: [], catalystSentiment: null, catalystSource: null };
  }

  const tone = classifyCatalystSentiment(top.headline);
  return {
    catalystScore: tone.score,
    catalystSentiment: tone.sentiment,
    catalystSource: top.source,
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
 * Long-setup momentum, 0–10, centered at 5 (a flat tape).
 *
 * sessionMove is the premarket percent change when the quote is live
 * (usingPriorSession false). Otherwise it is the prior-session change.
 * atrPct is that symbol's ATR as a percent of price. A missing ATR uses 2
 * so the score still has a scale; scoreInputs.atrPct stays null in that case.
 * sessionPoints = (sessionMove / atrPct) * 2.5, so a move of one ATR is ±2.5 points.
 * trendPoints, when either return exists, is the average of the 5-day and
 * 20-day returns on the same ATR scale at half weight (one ATR of multi-day
 * return is ±1.25 points).
 * combined = sessionPoints when trendPoints is missing, otherwise
 * 0.7 * sessionPoints + 0.3 * trendPoints.
 * score = clamp(5 + combined, 0, 10).
 * A negative session stays at or below 4.9. A drop of one ATR or more is
 * capped at 2, so a falling stock cannot post a high momentum score for a long setup.
 */
export function momentumScoreFromMoves(input: {
  sessionMove: number | null;
  atrPct?: number | null;
  fiveDayReturn?: number | null;
  twentyDayReturn?: number | null;
}): number | null {
  if (input.sessionMove == null || !Number.isFinite(input.sessionMove)) {
    return null;
  }
  const atr =
    input.atrPct != null && Number.isFinite(input.atrPct) && input.atrPct > 0
      ? input.atrPct
      : 2;
  const sessionPoints = (input.sessionMove / atr) * 2.5;
  const trendReturns = [input.fiveDayReturn, input.twentyDayReturn].filter(
    (value): value is number => value != null && Number.isFinite(value),
  );
  const trendPoints =
    trendReturns.length === 0
      ? null
      : (trendReturns.reduce((sum, value) => sum + value, 0) / trendReturns.length / atr) * 1.25;
  const combined = trendPoints == null ? sessionPoints : sessionPoints * 0.7 + trendPoints * 0.3;
  let score = Math.max(0, Math.min(10, 5 + combined));
  if (input.sessionMove < 0) {
    score = Math.min(score, input.sessionMove / atr <= -1 ? 2 : 4.9);
  }
  return Number(score.toFixed(1));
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
 * elapsed. The regular session waits 5 minutes, then divides cumulative
 * volume by the average volume expected for that same elapsed time.
 * A ratio of 1 scores 5. A null score always carries a note.
 */
export const EARLY_SESSION_VOLUME_NOTE = "early session";
export const SESSION_VOLUME_NOTE = "session volume unavailable";
export const AVERAGE_VOLUME_NOTE = "average volume unavailable";

export function earlySessionVolumeNote(
  session: MarketSession,
  easternMinutes: number,
): string | null {
  if (session !== "regular") {
    return null;
  }
  const elapsed = easternMinutes - (9 * 60 + 30);
  if (elapsed >= 0 && elapsed < 5) {
    return EARLY_SESSION_VOLUME_NOTE;
  }
  return null;
}

export function assessVolumeScore(input: {
  printVolume: number | null;
  averageVolume: number | null;
  /** Minutes since midnight in America/New_York. */
  easternMinutes: number;
  session: MarketSession;
}): { score: number | null; note: string | null } {
  if (earlySessionVolumeNote(input.session, input.easternMinutes)) {
    return { score: null, note: EARLY_SESSION_VOLUME_NOTE };
  }
  const print = input.printVolume;
  const average = input.averageVolume;
  if (print == null || !Number.isFinite(print) || print <= 0) {
    return { score: null, note: SESSION_VOLUME_NOTE };
  }
  if (average == null || !Number.isFinite(average) || average <= 0) {
    return { score: null, note: AVERAGE_VOLUME_NOTE };
  }
  const fraction = expectedVolumeFraction(input.session, input.easternMinutes);
  const ratio = print / (average * fraction);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return { score: null, note: SESSION_VOLUME_NOTE };
  }
  return { score: scaleLog(ratio, -1, 1), note: null };
}

export function volumeScoreTimeAdjusted(input: {
  printVolume: number | null;
  averageVolume: number | null;
  /** Minutes since midnight in America/New_York. */
  easternMinutes: number;
  session: MarketSession;
}): number | null {
  return assessVolumeScore(input).score;
}

function expectedVolumeFraction(session: MarketSession, easternMinutes: number): number {
  if (session === "premarket") {
    const elapsed = Math.min(330, Math.max(0, easternMinutes - 4 * 60));
    return Math.max(0.01, (elapsed / 330) * 0.08);
  }
  if (session === "regular") {
    const elapsed = Math.min(390, Math.max(5, easternMinutes - (9 * 60 + 30)));
    return elapsed / 390;
  }
  return 1;
}

function scaleLog(value: number, minLog: number, maxLog: number): number {
  const scaled = ((Math.log10(value) - minLog) / (maxLog - minLog)) * 10;
  return Number(Math.max(0, Math.min(10, scaled)).toFixed(1));
}

export interface GapDisciplineResult {
  convictionScore: number;
  suggestedAction: BestTradeSuggestedAction;
  setupType: SetupType;
  /** Upside move of at least 8%, when one exists. */
  extendedMove: number | null;
}

/**
 * Gap rules use the larger of the premarket and session moves.
 * +8% to +15%: subtract the 10–20 point chase penalty and never buy_watch.
 * +15% to +25%: cap conviction at 50 and never buy_watch.
 * +25% or more: cap conviction at 40, suggestedAction avoid, setupType gap_chase.
 * A long setup down 15% or more is avoid. Pass penaltyAlreadyApplied when the
 * 8–15% penalty is already in the score so a later pass only tightens caps.
 */
export function applyGapDiscipline(input: {
  convictionScore: number;
  suggestedAction: BestTradeSuggestedAction;
  setupType: SetupType;
  premarketChangePercent: number | null;
  sessionChangePercent: number | null;
  penaltyAlreadyApplied?: boolean;
}): GapDisciplineResult {
  const upside = extendedMovePercent({
    premarketChangePercent: input.premarketChangePercent,
    sessionChangePercent: input.sessionChangePercent,
  });
  const downsideCandidates = [input.premarketChangePercent, input.sessionChangePercent].filter(
    (value): value is number => value != null && Number.isFinite(value) && value <= -15,
  );
  const downside = downsideCandidates.length === 0 ? null : Math.min(...downsideCandidates);

  let convictionScore = input.convictionScore;
  let suggestedAction = input.suggestedAction;
  let setupType = input.setupType;

  if (upside != null && upside >= 25) {
    convictionScore = Math.min(convictionScore, 40);
    suggestedAction = "avoid";
    setupType = "gap_chase";
  } else if (upside != null && upside >= 15) {
    convictionScore = Math.min(convictionScore, 50);
    if (suggestedAction === "buy_watch") {
      suggestedAction = "wait_for_trigger";
    }
  } else if (upside != null) {
    if (!input.penaltyAlreadyApplied) {
      convictionScore = Math.max(0, Math.min(100, convictionScore - chasePenalty(upside)));
    }
    if (suggestedAction === "buy_watch") {
      suggestedAction = "wait_for_trigger";
    }
  }

  if (downside != null && setupType !== "gap_chase") {
    suggestedAction = "avoid";
    setupType = "avoid";
  }

  return {
    convictionScore,
    suggestedAction,
    setupType,
    extendedMove: upside,
  };
}

/** About 10 points at 8%, rising to 20 at 15% or more. Used for the +8% to +15% band. */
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

const EARNINGS_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export function earningsRiskText(
  tradingDays: number,
  when?: { date: string; time?: "before_open" | "after_close" | "unknown" | null },
): string {
  const span =
    tradingDays === 0
      ? "Earnings today"
      : `Earnings in ${tradingDays} day${tradingDays === 1 ? "" : "s"}`;
  if (!when?.date) {
    return span;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(when.date);
  const formatted = match
    ? `${EARNINGS_MONTHS[Number(match[2]) - 1] ?? when.date} ${Number(match[3])}`
    : when.date;
  if (when.time === "before_open") {
    return `${span} (${formatted}, before open)`;
  }
  if (when.time === "after_close") {
    return `${span} (${formatted}, after close)`;
  }
  return `${span} (${formatted})`;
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
