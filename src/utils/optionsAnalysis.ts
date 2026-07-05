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

export function interpretIvRank(rank: number | null): string {
  if (rank == null) {
    return "unknown";
  }
  if (rank >= 80) {
    return "very_high — options are EXPENSIVE, consider selling premium or avoiding buying";
  }
  if (rank >= 50) {
    return "high — options are above average cost, buy carefully";
  }
  if (rank >= 30) {
    return "moderate — options are fairly priced";
  }
  if (rank >= 10) {
    return "low — options are CHEAP, good time to buy";
  }
  return "very_low — options are very cheap, strong buy signal for premium buyers";
}

export function ivRecommendation(ivRank: number | null): string {
  if (ivRank == null) {
    return "Insufficient data to recommend";
  }
  if (ivRank >= 80) {
    return "Avoid buying options — you are overpaying. Consider waiting for IV to drop or use spreads to reduce cost.";
  }
  if (ivRank >= 50) {
    return "Options are above average cost. If buying, use defined-risk spreads rather than naked long options.";
  }
  if (ivRank >= 30) {
    return "Options are fairly priced. Buying single-leg options is reasonable with a clear directional thesis.";
  }
  return "Options are cheap — good environment for buying calls or puts outright. IV likely to expand in your favor.";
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
