import type { OhlcvBar } from "../types/marketResearch.js";
import type { BestTradeSuggestedAction } from "../types/trading.js";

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
