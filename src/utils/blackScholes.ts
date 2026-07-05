import type { OptionLegType } from "./optionsAnalysis.js";

/** Standard normal CDF (Abramowitz & Stegun approximation). */
export function normalCdf(x: number): number {
  if (x >= 8) {
    return 1;
  }
  if (x <= -8) {
    return 0;
  }

  const sign = x < 0 ? -1 : 1;
  const abs = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * abs);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf =
    1 -
    (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-abs * abs));
  return 0.5 * (1 + sign * erf);
}

/**
 * Black-Scholes option price per share.
 * At expiration (T <= 0), returns intrinsic value only.
 */
export function blackScholesPrice(
  stockPrice: number,
  strike: number,
  timeYears: number,
  riskFreeRate: number,
  impliedVolatility: number,
  optionType: OptionLegType,
): number {
  if (timeYears <= 0) {
    if (optionType === "call") {
      return Math.max(0, stockPrice - strike);
    }
    return Math.max(0, strike - stockPrice);
  }

  if (impliedVolatility <= 0 || stockPrice <= 0 || strike <= 0) {
    return 0;
  }

  const sqrtT = Math.sqrt(timeYears);
  const d1 =
    (Math.log(stockPrice / strike) +
      (riskFreeRate + 0.5 * impliedVolatility ** 2) * timeYears) /
    (impliedVolatility * sqrtT);
  const d2 = d1 - impliedVolatility * sqrtT;

  let price: number;
  if (optionType === "call") {
    price =
      stockPrice * normalCdf(d1) -
      strike * Math.exp(-riskFreeRate * timeYears) * normalCdf(d2);
  } else {
    price =
      strike * Math.exp(-riskFreeRate * timeYears) * normalCdf(-d2) -
      stockPrice * normalCdf(-d1);
  }

  return Math.max(0, Number(price.toFixed(4)));
}

export function generatePriceScenarios(
  currentPrice: number,
  priceScenarios?: number[],
): number[] {
  if (priceScenarios?.length) {
    return priceScenarios.map((price) => Number(price.toFixed(2)));
  }
  return Array.from({ length: 9 }, (_, index) => {
    const pct = -20 + index * 5;
    return Number((currentPrice * (1 + pct / 100)).toFixed(2));
  });
}

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function generateDateScenarios(
  expiration: string,
  daysToExp: number,
  dateScenarios?: string[],
): string[] {
  if (dateScenarios?.length) {
    return [...new Set(dateScenarios)].sort();
  }

  const today = todayIsoDate();
  const expDate = new Date(`${expiration}T00:00:00Z`);
  const todayDate = new Date(`${today}T00:00:00Z`);

  const halfwayDate = new Date(todayDate);
  halfwayDate.setUTCDate(halfwayDate.getUTCDate() + Math.max(1, Math.floor(daysToExp / 2)));
  const threeBefore = new Date(expDate);
  threeBefore.setUTCDate(threeBefore.getUTCDate() - 3);

  const dates = [
    today,
    halfwayDate < expDate ? halfwayDate.toISOString().slice(0, 10) : today,
    threeBefore > todayDate ? threeBefore.toISOString().slice(0, 10) : today,
    expiration,
  ];

  return [...new Set(dates)].sort();
}

export function daysBetween(fromDate: string, toDate: string): number {
  const from = new Date(`${fromDate}T00:00:00Z`);
  const to = new Date(`${toDate}T00:00:00Z`);
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 86_400_000));
}

export function generatePnlSummary(
  optionType: OptionLegType,
  strike: number,
  premiumPaid: number,
  contracts: number,
  totalCost: number,
  breakeven: number,
  breakevenPct: number,
  daysToExp: number,
  ivDecimal: number,
): string {
  const direction = optionType === "call" ? "rise above" : "fall below";
  const ivPct = Number((ivDecimal * 100).toFixed(1));
  const action = optionType === "call" ? "buy shares" : "sell shares";
  const ivNote =
    ivDecimal > 0.5
      ? "options are expensive, theta will hurt daily"
      : "options are reasonably priced";

  return (
    `You paid $${premiumPaid}/share ($${totalCost} total for ${contracts} contract(s)) ` +
    `for the right to ${action} at $${strike}. ` +
    `The stock needs to ${direction} $${breakeven} (${breakevenPct}% move) ` +
    `by ${daysToExp} days from now to be profitable at expiration. ` +
    `Current IV is ${ivPct}% — ${ivNote}. ` +
    `Maximum loss is $${totalCost} (100% of premium) if the stock stays below the strike at expiration.`
  );
}
