import type { YahooQuote } from "../types/market.js";
import { logger } from "../utils/logger.js";

/** Absolute difference in percentage points that marks a baseline disagreement. */
export const CHANGE_DISAGREEMENT_POINTS = 15;

export const INCONSISTENT_PRICE_RISK = "Price change inconsistent across sources";

export interface ChangeBaseline {
  source: string | null;
  price: number | null;
  previousClose: number | null;
  changePercent: number | null;
}

const trustedBaselines = new Map<string, ChangeBaseline>();
const alternateBaselines = new WeakMap<YahooQuote, ChangeBaseline>();

export function clearTrustedBaselines(): void {
  trustedBaselines.clear();
}

export function trustedBaseline(symbol: string): ChangeBaseline | null {
  return trustedBaselines.get(symbol.toUpperCase()) ?? null;
}

export function rememberTrustedBaseline(symbol: string, baseline: ChangeBaseline): void {
  if (baseline.changePercent == null || baseline.previousClose == null) {
    return;
  }
  trustedBaselines.set(symbol.toUpperCase(), baseline);
}

/** A listing date counts when it falls inside the last `days` calendar days. */
export function listedWithinDays(
  ipoDate: string | null | undefined,
  now: Date,
  days: number,
): boolean {
  if (!ipoDate) {
    return false;
  }
  const listed = Date.parse(`${ipoDate}T00:00:00Z`);
  if (!Number.isFinite(listed)) {
    return false;
  }
  const ageDays = (now.getTime() - listed) / 86_400_000;
  return ageDays >= 0 && ageDays <= days;
}

export const LISTING_AGREEMENT_POINTS = 25;

/**
 * For a recent listing, keep the previous close whose move at the live price
 * stays within 25 points of the previous call. An IPO or offer price that
 * implies a much larger move is rejected. No agreeing close means no change.
 */
export function chooseListingBaseline(input: {
  symbol: string;
  livePrice: number | null;
  previousCall: ChangeBaseline | null;
  candidates: ChangeBaseline[];
}): {
  applied: boolean;
  changePercent: number | null;
  previousClose: number | null;
  source: string | null;
} {
  const logged = input.candidates.map((candidate) => ({
    source: candidate.source,
    price: candidate.price,
    previousClose: candidate.previousClose,
    changePercent: candidate.changePercent,
    impliedChangePercent: impliedChangePercent(input.livePrice, candidate.previousClose),
  }));
  logger.warn("[quotes] previous close candidates", {
    symbol: input.symbol.toUpperCase(),
    livePrice: input.livePrice,
    previousCall: input.previousCall,
    candidates: logged,
  });

  const impliedValues = logged
    .map((candidate) => candidate.impliedChangePercent)
    .filter((value): value is number => value != null);
  const sourcesConflict =
    impliedValues.length >= 2 &&
    Math.max(...impliedValues) - Math.min(...impliedValues) > LISTING_AGREEMENT_POINTS;
  const reference = input.previousCall?.changePercent ?? null;
  if (input.livePrice == null || reference == null) {
    if (sourcesConflict) {
      return { applied: true, changePercent: null, previousClose: null, source: null };
    }
    return { applied: false, changePercent: null, previousClose: null, source: null };
  }

  const agreeing = logged
    .filter(
      (candidate) =>
        candidate.impliedChangePercent != null &&
        Math.abs(candidate.impliedChangePercent - reference) <= LISTING_AGREEMENT_POINTS,
    )
    .sort(
      (left, right) =>
        Math.abs((left.impliedChangePercent ?? 0) - reference) -
        Math.abs((right.impliedChangePercent ?? 0) - reference),
    );
  const best = agreeing[0];
  if (!best || best.impliedChangePercent == null) {
    return { applied: true, changePercent: null, previousClose: null, source: null };
  }
  return {
    applied: true,
    changePercent: best.impliedChangePercent,
    previousClose: best.previousClose,
    source: best.source,
  };
}

export function impliedChangePercent(
  price: number | null,
  previousClose: number | null,
): number | null {
  if (
    price == null ||
    previousClose == null ||
    !Number.isFinite(price) ||
    !Number.isFinite(previousClose) ||
    price <= 0 ||
    previousClose <= 0
  ) {
    return null;
  }
  return Number((((price - previousClose) / previousClose) * 100).toFixed(2));
}

export function changesDisagree(left: number | null, right: number | null): boolean {
  if (left == null || right == null || !Number.isFinite(left) || !Number.isFinite(right)) {
    return false;
  }
  return Math.abs(left - right) > CHANGE_DISAGREEMENT_POINTS;
}

/**
 * The previous close that produces changePercent from price.
 * When the quoted close already matches that percent, keep it.
 */
export function baselineFromPrint(input: {
  source: string | null;
  price: number | null;
  changePercent: number | null;
  previousClose?: number | null;
}): ChangeBaseline {
  const quotedClose = input.previousClose ?? null;
  let changePercent = input.changePercent;
  if (changePercent == null) {
    changePercent = impliedChangePercent(input.price, quotedClose);
  }
  const implied = impliedChangePercent(input.price, quotedClose);
  const quotedMatches =
    changePercent != null && implied != null && Math.abs(implied - changePercent) <= 0.75;
  let previousClose = quotedMatches ? quotedClose : null;
  if (
    previousClose == null &&
    input.price != null &&
    input.price > 0 &&
    changePercent != null &&
    changePercent > -100
  ) {
    previousClose = Number((input.price / (1 + changePercent / 100)).toFixed(2));
  }
  return {
    source: input.source,
    price: input.price,
    previousClose: previousClose ?? quotedClose,
    changePercent,
  };
}

export function rememberAlternateBaseline(quote: YahooQuote, baseline: ChangeBaseline): void {
  if (baseline.changePercent == null) {
    return;
  }
  alternateBaselines.set(quote, baseline);
}

export function alternateBaseline(quote: YahooQuote | null | undefined): ChangeBaseline | null {
  if (!quote) {
    return null;
  }
  return alternateBaselines.get(quote) ?? null;
}

function changeImpliedByBaseline(
  price: number | null,
  baseline: ChangeBaseline | null | undefined,
): number | null {
  if (!baseline) {
    return null;
  }
  return impliedChangePercent(price, baseline.previousClose) ?? baseline.changePercent;
}

/**
 * Compare the displayed change with the change implied by the previous
 * call's previous close at this price, and with a second source.
 * Either disagreement of more than 15 points is suspect. A suspect reading
 * does not replace the trusted close, so a stale reference keeps failing.
 */
export function reviewDisplayedChange(input: {
  symbol: string;
  current: ChangeBaseline;
  alternate?: ChangeBaseline | null;
  commit: boolean;
}): { suspect: boolean; baselines: ChangeBaseline[] } {
  const currentChange = input.current.changePercent;
  if (currentChange == null || !Number.isFinite(currentChange)) {
    return { suspect: false, baselines: [] };
  }

  const key = input.symbol.toUpperCase();
  const prior = trustedBaselines.get(key);
  const impliedByPrior = changeImpliedByBaseline(input.current.price, prior);
  const impliedByAlternate = changeImpliedByBaseline(input.current.price, input.alternate);
  const priorDisagrees = changesDisagree(currentChange, impliedByPrior);
  const secondDisagrees = changesDisagree(currentChange, impliedByAlternate);

  if (priorDisagrees || secondDisagrees) {
    const baselines: ChangeBaseline[] = [input.current];
    if (secondDisagrees && input.alternate) {
      baselines.push(input.alternate);
    }
    if (priorDisagrees && prior) {
      baselines.push(prior);
    }
    logger.warn("[quotes] previous close disagreement", {
      symbol: key,
      baselines,
      impliedByPreviousClose: impliedByPrior,
      impliedBySecondSource: impliedByAlternate,
    });
    return { suspect: true, baselines };
  }

  if (input.commit) {
    trustedBaselines.set(key, input.current);
  }
  return { suspect: false, baselines: [] };
}
