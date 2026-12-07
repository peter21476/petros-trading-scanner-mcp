import type { YahooQuote } from "../types/market.js";
import { logger } from "../utils/logger.js";
import { getEasternDateKey } from "../utils/marketSession.js";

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
const sourceCloseMemory = new WeakMap<YahooQuote, Record<string, number>>();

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

/** Previous closes farther apart than this fraction of the larger close disagree. */
const CLOSE_DISAGREEMENT_RATIO = 0.1;

/** A daily-bar move beyond this percent is not scored. */
const EXTREME_MOVE_PERCENT = 40;

export interface PriceBaselineDecision {
  dataQuality: "ok" | "suspect";
  dataQualityReason: string | null;
  changePercent: number | null;
  previousClose: number | null;
  source: string | null;
  /** Null when the percent must not feed momentum. Unset when the score is computed elsewhere. */
  momentumScore?: null;
}

interface CloseCandidate {
  source: string;
  previousClose: number;
  impliedChangePercent: number;
}

function sourceKey(source: string): string {
  const text = source.trim().toLowerCase();
  if (text.includes("finnhub")) return "finnhub";
  if (text.includes("nasdaq") || text === "premarket") return "nasdaq";
  if (text.includes("yahoo")) return "yahoo";
  if (text.includes("finviz")) return "finviz";
  if (text.includes("previous")) return "previous-call";
  return text.split(/\s+/)[0] || "unknown";
}

/**
 * A recent listing must not use an IPO or offer price. That close implies a
 * move beyond 25% and does not agree with any other source.
 */
function isOfferPrice(implied: number, others: number[]): boolean {
  if (Math.abs(implied) <= LISTING_AGREEMENT_POINTS) {
    return false;
  }
  return others.every((other) => Math.abs(implied - other) > LISTING_AGREEMENT_POINTS);
}

function describeCloses(rows: CloseCandidate[]): string {
  return rows
    .map(
      (row) =>
        `${row.source} ${row.impliedChangePercent >= 0 ? "+" : ""}${row.impliedChangePercent.toFixed(2)}% (close ${row.previousClose})`,
    )
    .join("; ");
}

function closesDiffer(left: number, right: number): boolean {
  const basis = Math.max(Math.abs(left), Math.abs(right));
  if (!(basis > 0)) {
    return false;
  }
  return Math.abs(left - right) / basis > CLOSE_DISAGREEMENT_RATIO;
}

function anyClosesDisagree(closes: number[]): boolean {
  for (let left = 0; left < closes.length; left += 1) {
    for (let right = left + 1; right < closes.length; right += 1) {
      if (closesDiffer(closes[left]!, closes[right]!)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Trading date of a daily bar. A midnight-UTC stamp is that UTC date, not
 * the previous Eastern evening. Any later stamp uses the Eastern date.
 */
function barSessionDateKey(parsed: Date): string {
  const eastern = getEasternDateKey(parsed);
  const utc = parsed.toISOString().slice(0, 10);
  return utc > eastern ? utc : eastern;
}

/**
 * Close of the last daily bar from a completed session before today's
 * Eastern date. Today's bar is still forming and is not a previous close.
 */
export function previousSessionClose(
  bars: Array<{ date: string; close: number }>,
  now: Date = new Date(),
): number | null {
  const todayKey = getEasternDateKey(now);
  let bestTime = Number.NEGATIVE_INFINITY;
  let bestClose: number | null = null;
  for (const bar of bars) {
    if (!(bar.close > 0) || !bar.date) {
      continue;
    }
    const parsed = new Date(bar.date);
    const time = parsed.getTime();
    if (!Number.isFinite(time) || barSessionDateKey(parsed) >= todayKey || time < bestTime) {
      continue;
    }
    bestTime = time;
    bestClose = bar.close;
  }
  return bestClose;
}

/**
 * The daily bar from the previous regular session is the previous close.
 * Quote closes more than 10% away from it are discarded and cannot set the
 * baseline. With no daily bar, quote closes that disagree by more than 10%
 * are suspect. A daily-bar move beyond 40% is not scored.
 */
export function selectPriceBaseline(input: {
  symbol: string;
  price: number | null;
  /** Previous close by source name. */
  candidates: Record<string, number | null | undefined>;
  referenceChangePercent: number | null;
  recentListing?: boolean;
  /** Last completed daily bar close. Null when bars were unavailable. */
  dailyBarClose?: number | null;
}): PriceBaselineDecision {
  const rows: CloseCandidate[] = [];
  for (const [source, previousClose] of Object.entries(input.candidates)) {
    if (previousClose == null || !(previousClose > 0)) {
      continue;
    }
    const implied = impliedChangePercent(input.price, previousClose);
    if (implied == null) {
      continue;
    }
    rows.push({ source: sourceKey(source), previousClose, impliedChangePercent: implied });
  }

  const usable = input.recentListing
    ? rows.filter((row) => {
        const others = rows
          .filter((other) => other !== row)
          .map((other) => other.impliedChangePercent);
        return !isOfferPrice(row.impliedChangePercent, others);
      })
    : rows;

  const logSuspect = (reason: string): PriceBaselineDecision => {
    logger.debug("[quotes] previous close candidates", {
      symbol: input.symbol.toUpperCase(),
      price: input.price,
      candidates: Object.fromEntries(rows.map((row) => [row.source, row.previousClose])),
      impliedChange: Object.fromEntries(rows.map((row) => [row.source, row.impliedChangePercent])),
    });
    return {
      dataQuality: "suspect",
      dataQualityReason: reason,
      changePercent: null,
      previousClose: null,
      source: null,
      momentumScore: null,
    };
  };

  const dailyBarClose = input.dailyBarClose;
  if (dailyBarClose != null && dailyBarClose > 0) {
    const kept: CloseCandidate[] = [];
    for (const row of rows) {
      if (!closesDiffer(row.previousClose, dailyBarClose)) {
        kept.push(row);
        continue;
      }
      logger.info("[quotes] discarded previous close", {
        symbol: input.symbol.toUpperCase(),
        source: row.source,
        value: row.previousClose,
        dailyBarClose,
      });
    }
    const implied = impliedChangePercent(input.price, dailyBarClose);
    if (implied == null) {
      return logSuspect("Daily bar close was available but the live price was not");
    }
    const extreme = Math.abs(implied) > EXTREME_MOVE_PERCENT;
    const remainingDisagree = anyClosesDisagree(kept.map((row) => row.previousClose));
    if (extreme || remainingDisagree) {
      const reason = extreme
        ? `Daily bar close ${dailyBarClose} implies ${implied >= 0 ? "+" : ""}${implied.toFixed(2)}%, above ${EXTREME_MOVE_PERCENT}%`
        : `Previous closes disagree by more than 10%: ${describeCloses(kept)}`;
      return logSuspect(reason);
    }
    return {
      dataQuality: "ok",
      dataQualityReason: null,
      changePercent: implied,
      previousClose: dailyBarClose,
      source: "daily-bar",
    };
  }

  if (anyClosesDisagree(rows.map((row) => row.previousClose))) {
    return logSuspect(`Previous closes disagree by more than 10%: ${describeCloses(rows)}`);
  }

  if (usable.length === 0) {
    return logSuspect(
      rows.length === 0
        ? "No previous close was available"
        : `Ignored an IPO or offer price: ${describeCloses(rows)}`,
    );
  }

  const impliedValues = usable.map((row) => row.impliedChangePercent);
  const spread = Math.max(...impliedValues) - Math.min(...impliedValues);
  const reference = input.referenceChangePercent;

  if (reference != null && Number.isFinite(reference)) {
    const best = [...usable].sort(
      (left, right) =>
        Math.abs(left.impliedChangePercent - reference) -
        Math.abs(right.impliedChangePercent - reference),
    )[0]!;
    const closeEnough =
      Math.abs(best.impliedChangePercent - reference) <= LISTING_AGREEMENT_POINTS;
    // One close has nothing to disagree with. Several closes are usable only
    // when the closest one still matches the prior print.
    if (closeEnough || usable.length === 1) {
      return {
        dataQuality: "ok",
        dataQualityReason: null,
        changePercent: best.impliedChangePercent,
        previousClose: best.previousClose,
        source: best.source,
      };
    }
    return logSuspect(
      `No previous close is within 25 points of the prior change ${reference}%: ${describeCloses(usable)}`,
    );
  }

  const outlier =
    usable.length > 1 &&
    usable.some((row) =>
      usable
        .filter((other) => other !== row)
        .every(
          (other) =>
            Math.abs(row.impliedChangePercent - other.impliedChangePercent) >
            LISTING_AGREEMENT_POINTS,
        ),
    );
  if (spread > CHANGE_DISAGREEMENT_POINTS || outlier) {
    return logSuspect(`Previous closes disagree: ${describeCloses(usable)}`);
  }

  const mid = impliedValues.reduce((sum, value) => sum + value, 0) / impliedValues.length;
  const best = [...usable].sort(
    (left, right) =>
      Math.abs(left.impliedChangePercent - mid) - Math.abs(right.impliedChangePercent - mid),
  )[0]!;
  return {
    dataQuality: "ok",
    dataQualityReason: null,
    changePercent: best.impliedChangePercent,
    previousClose: best.previousClose,
    source: best.source,
  };
}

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
  dailyBarClose?: number | null;
}): {
  applied: boolean;
  changePercent: number | null;
  previousClose: number | null;
  source: string | null;
} {
  const candidates: Record<string, number> = {};
  for (const candidate of input.candidates) {
    if (candidate.previousClose == null || candidate.previousClose <= 0) {
      continue;
    }
    const source = candidate.source ?? "unknown";
    if (candidates[source] == null) {
      candidates[source] = candidate.previousClose;
    }
  }
  const decision = selectPriceBaseline({
    symbol: input.symbol,
    price: input.livePrice,
    candidates,
    referenceChangePercent: input.previousCall?.changePercent ?? null,
    recentListing: true,
    dailyBarClose: input.dailyBarClose,
  });
  return {
    applied: decision.dataQuality === "suspect" || decision.changePercent != null,
    changePercent: decision.changePercent,
    previousClose: decision.previousClose,
    source: decision.source,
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

export function rememberSourceClose(
  quote: YahooQuote,
  source: string | null | undefined,
  previousClose: number | null | undefined,
): void {
  if (!source || previousClose == null || !(previousClose > 0)) {
    return;
  }
  const existing = sourceCloseMemory.get(quote) ?? {};
  if (existing[source] == null) {
    existing[source] = previousClose;
  }
  sourceCloseMemory.set(quote, existing);
}

export function rememberedSourceCloses(
  quote: YahooQuote | null | undefined,
): Record<string, number> {
  if (!quote) {
    return {};
  }
  return sourceCloseMemory.get(quote) ?? {};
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
