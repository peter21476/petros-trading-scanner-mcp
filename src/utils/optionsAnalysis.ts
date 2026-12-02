import type { YahooOptionContract } from "../services/yahooOptionsChain.js";

export type OptionLegType = "call" | "put";

export function approximateDelta(
  contractType: OptionLegType,
  strike: number,
  currentPrice: number,
  contract?: YahooOptionContract,
): number {
  if (contractType === "call") {
    if (strike < currentPrice * 0.95) {
      return 0.75;
    }
    if (strike > currentPrice * 1.05) {
      return 0.25;
    }
    return 0.5;
  }
  if (strike > currentPrice * 1.05) {
    return -0.75;
  }
  if (strike < currentPrice * 0.95) {
    return -0.25;
  }
  return -0.5;
}

export function interpretContract(
  contractType: OptionLegType,
  strike: number,
  currentPrice: number,
  days: number,
  absDelta: number,
  iv: number,
  breakevenPct: number,
): string {
  let moneyness = "at-the-money";
  if (contractType === "call") {
    if (strike < currentPrice * 0.98) {
      moneyness = "in-the-money";
    } else if (strike > currentPrice * 1.02) {
      moneyness = "out-of-the-money";
    }
  } else if (strike > currentPrice * 1.02) {
    moneyness = "in-the-money";
  } else if (strike < currentPrice * 0.98) {
    moneyness = "out-of-the-money";
  }

  const ivDesc =
    iv > 0.5 ? "expensive (high IV)" : iv < 0.2 ? "cheap (low IV)" : "fairly priced";
  const timeDesc = days < 30 ? "short-term" : "medium-term";

  return (
    `${timeDesc} ${moneyness} ${contractType} — stock needs to move ` +
    `${breakevenPct}% to break even by expiration. Options are currently ${ivDesc}.`
  );
}

/** Decimal IV below this is a stale or unusable Yahoo quote (about 5%). */
export const MIN_RELIABLE_IMPLIED_VOL = 0.05;

/** Strikes within this fraction of spot count as at-the-money. */
export const ATM_STRIKE_BAND = 0.03;

export const MIN_IV_CONTRACTS = 4;

export const IV_UNRELIABLE_WARNING =
  "Implied volatility unavailable or unreliable, likely market closed or stale quotes";

export const IV_INSUFFICIENT_RECOMMENDATION =
  "Insufficient data. Do not use for trading decisions.";

export type IvSampleConfidence = "high" | "low" | null;

export interface ExpirationCandidate {
  expiration: string;
  daysToExpiration: number;
}

export interface AtmIvSample {
  currentIV: number | null;
  contractsUsed: number;
  confidence: IvSampleConfidence;
}

/**
 * Soonest expiration inside the window. Does not fall through to a nearer
 * expiration outside the window (the old 7+ day rule).
 */
export function firstExpirationInWindow<T extends ExpirationCandidate>(
  expirations: T[],
  minDays = 14,
  maxDays = 45,
): T | null {
  const matches = expirations
    .filter(
      (item) =>
        item.daysToExpiration >= minDays && item.daysToExpiration <= maxDays,
    )
    .sort((a, b) => a.daysToExpiration - b.daysToExpiration);
  return matches[0] ?? null;
}

/**
 * ATM contract with a usable quote. Near-zero Yahoo IV (premarket, after hours,
 * stale chains) is rejected, as are locked markets with no bid/ask or no size.
 */
export function isReliableAtmContract(
  contract: YahooOptionContract,
  underlyingPrice: number,
): boolean {
  const strike = contract.strike;
  const iv = contract.impliedVolatility;
  if (
    underlyingPrice <= 0 ||
    strike == null ||
    iv == null ||
    !Number.isFinite(strike) ||
    !Number.isFinite(iv)
  ) {
    return false;
  }
  if (iv < MIN_RELIABLE_IMPLIED_VOL) {
    return false;
  }
  if (contract.bid == null || contract.bid <= 0 || contract.ask == null || contract.ask <= 0) {
    return false;
  }
  const volume = contract.volume ?? 0;
  const openInterest = contract.openInterest ?? 0;
  if (!(volume > 0 || openInterest > 0)) {
    return false;
  }
  if (
    strike < underlyingPrice * (1 - ATM_STRIKE_BAND) ||
    strike > underlyingPrice * (1 + ATM_STRIKE_BAND)
  ) {
    return false;
  }
  return true;
}

export function ivSampleConfidence(contractsUsed: number): IvSampleConfidence {
  if (contractsUsed >= 8) {
    return "high";
  }
  if (contractsUsed >= MIN_IV_CONTRACTS) {
    return "low";
  }
  return null;
}

/** Average validated ATM IV in percent. Null unless at least 4 contracts qualify. */
export function summarizeReliableAtmIv(
  contracts: YahooOptionContract[],
  underlyingPrice: number,
): AtmIvSample {
  const valid = contracts.filter((contract) =>
    isReliableAtmContract(contract, underlyingPrice),
  );
  const contractsUsed = valid.length;
  const confidence = ivSampleConfidence(contractsUsed);
  if (confidence == null) {
    return { currentIV: null, contractsUsed, confidence: null };
  }
  const averageDecimal =
    valid.reduce((sum, contract) => sum + (contract.impliedVolatility ?? 0), 0) /
    contractsUsed;
  return {
    currentIV: Number((averageDecimal * 100).toFixed(2)),
    contractsUsed,
    confidence,
  };
}

/**
 * Neutral IV-versus-realized comparison. Only emitted when confidence is set
 * and the ratio exists. Never a buy or sell signal.
 */
export function ivVsHvRecommendation(
  ivVsHvRatio: number | null,
  confidence: IvSampleConfidence,
): string {
  if (confidence == null || ivVsHvRatio == null) {
    return IV_INSUFFICIENT_RECOMMENDATION;
  }
  if (ivVsHvRatio > 1) {
    return "IV above recent realized volatility";
  }
  if (ivVsHvRatio < 1) {
    return "IV below recent realized volatility";
  }
  return "IV in line with recent realized volatility";
}

/** Dollar move implied by IV through the selected expiration. Uses a 365-day year. */
export function expectedMoveFromIv(
  price: number,
  ivPercent: number,
  daysToExpiration: number,
): number | null {
  if (
    price <= 0 ||
    ivPercent <= 0 ||
    daysToExpiration <= 0 ||
    !Number.isFinite(price) ||
    !Number.isFinite(ivPercent) ||
    !Number.isFinite(daysToExpiration)
  ) {
    return null;
  }
  return Number(
    (price * (ivPercent / 100) * Math.sqrt(daysToExpiration / 365)).toFixed(2),
  );
}

/** Annualized 30-day historical volatility from daily closes (%). */
export function rollingHistoricalVolatility(closes: number[], window = 30): number[] {
  const hv: number[] = [];
  for (let i = 0; i < closes.length; i += 1) {
    if (i < window) {
      hv.push(NaN);
      continue;
    }
    const returns: number[] = [];
    for (let j = i - window + 1; j <= i; j += 1) {
      const prev = closes[j - 1];
      if (prev != null && prev !== 0) {
        returns.push((closes[j]! - prev) / prev);
      }
    }
    if (returns.length < window - 1) {
      hv.push(NaN);
      continue;
    }
    const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
    const variance =
      returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length;
    hv.push(Math.sqrt(variance) * Math.sqrt(252) * 100);
  }
  return hv;
}

export function percentileBelow(series: number[], value: number): number {
  if (series.length === 0) {
    return 0;
  }
  const below = series.filter((item) => item < value).length;
  return (below / series.length) * 100;
}
