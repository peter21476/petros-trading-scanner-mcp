import type { FuturesResponse, QuotePoint } from "../types/market.js";

const INDEX_KEYS = ["nasdaq100", "sp500", "dow", "russell2000"] as const;

const STALE_WARNINGS: Record<string, string> = {
  dow: "Dow futures change looks stale",
  nasdaq100: "Nasdaq 100 futures change looks stale",
  sp500: "S&P 500 futures change looks stale",
  russell2000: "Russell 2000 futures change looks stale",
  crudeOil: "Crude oil futures change looks stale",
  gold: "Gold futures change looks stale",
  bitcoin: "Bitcoin futures change looks stale",
};

function movedIndex(quote: QuotePoint | undefined): boolean {
  return quote?.changePercent != null && Math.abs(quote.changePercent) > 0.3;
}

/**
 * A row that prints exactly 0 / 0 while at least two other indexes moved
 * is kept and marked stale. The same check applies to every futures row.
 */
export function flagStaleFutures(futures: FuturesResponse["futures"]): string[] {
  const warnings: string[] = [];
  const rows: Array<[string, QuotePoint | undefined]> = [
    ["nasdaq100", futures.nasdaq100],
    ["sp500", futures.sp500],
    ["dow", futures.dow],
    ["russell2000", futures.russell2000],
    ["crudeOil", futures.crudeOil],
    ["gold", futures.gold],
    ["bitcoin", futures.bitcoin],
  ];

  for (const [key, row] of rows) {
    if (!row || row.change !== 0 || row.changePercent !== 0) {
      continue;
    }
    const othersMoved = INDEX_KEYS.filter((indexKey) => indexKey !== key).filter((indexKey) =>
      movedIndex(futures[indexKey]),
    ).length;
    if (othersMoved < 2) {
      continue;
    }
    row.stale = true;
    const warning = STALE_WARNINGS[key];
    if (warning) {
      warnings.push(warning);
    }
  }

  return warnings;
}
