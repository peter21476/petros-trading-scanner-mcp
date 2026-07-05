import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { fetchYahooChart } from "./yahooChart.js";
import {
  daysToExpiration,
  fetchYahooOptionsChain,
  formatExpirationDate,
  type YahooOptionContract,
} from "./yahooOptionsChain.js";
import { logger } from "../utils/logger.js";
import {
  interpretIvRank,
  ivRecommendation,
  percentileBelow,
  rollingHistoricalVolatility,
} from "../utils/optionsAnalysis.js";
import type { IvRankResponse, SymbolIvRank } from "../types/marketResearch.js";

function atmIvFromChain(
  contracts: YahooOptionContract[],
  currentPrice: number,
): number[] {
  const ivs: number[] = [];
  for (const row of contracts) {
    const strike = row.strike;
    const iv = row.impliedVolatility;
    if (
      strike == null ||
      iv == null ||
      iv <= 0 ||
      strike < currentPrice * 0.97 ||
      strike > currentPrice * 1.03
    ) {
      continue;
    }
    ivs.push(iv * 100);
  }
  return ivs;
}

async function fetchCurrentIv(
  symbol: string,
  currentPrice: number,
): Promise<number | null> {
  const base = await fetchYahooOptionsChain(symbol);
  if (!base?.expirationDates?.length) {
    return null;
  }

  for (const expirationTs of base.expirationDates) {
    const expiration = formatExpirationDate(expirationTs);
    if (daysToExpiration(expiration) < 7) {
      continue;
    }

    const chain =
      base.expirationDates[0] === expirationTs && base.options?.[0]
        ? base
        : await fetchYahooOptionsChain(symbol, expirationTs);
    const block = chain?.options?.[0];
    if (!block) {
      continue;
    }

    const ivs = [
      ...atmIvFromChain(block.calls ?? [], currentPrice),
      ...atmIvFromChain(block.puts ?? [], currentPrice),
    ];
    if (ivs.length > 0) {
      return Number((ivs.reduce((sum, value) => sum + value, 0) / ivs.length).toFixed(2));
    }
  }

  return null;
}

async function computeSymbolIvRank(
  symbol: string,
  lookbackDays: number,
): Promise<SymbolIvRank> {
  const upper = symbol.toUpperCase();

  try {
    const { bars } = await fetchYahooChart(upper, "1y", "1d");
    const trimmed = bars.slice(-lookbackDays);
    if (trimmed.length < 30) {
      return { symbol: upper, error: "Insufficient historical data" };
    }

    const closes = trimmed.map((bar) => bar.close);
    const currentPrice = closes.at(-1)!;
    const hvSeries = rollingHistoricalVolatility(closes, 30).filter(
      (value) => Number.isFinite(value),
    );

    if (hvSeries.length === 0) {
      return { symbol: upper, error: "Could not compute historical volatility" };
    }

    let currentIv = await fetchCurrentIv(upper, currentPrice);
    const currentHv30 = Number(hvSeries.at(-1)!.toFixed(2));

    if (currentIv == null) {
      currentIv = currentHv30;
    }

    const hv52wHigh = Number(Math.max(...hvSeries).toFixed(2));
    const hv52wLow = Number(Math.min(...hvSeries).toFixed(2));

    let ivRank: number | null = null;
    if (currentIv != null && hv52wHigh !== hv52wLow) {
      ivRank = Number(
        (((currentIv - hv52wLow) / (hv52wHigh - hv52wLow)) * 100).toFixed(1),
      );
    }

    const ivPercentile =
      currentIv != null
        ? Number(percentileBelow(hvSeries, currentIv).toFixed(1))
        : null;

    const expectedMove30d =
      currentIv != null
        ? Number(
            (currentPrice * (currentIv / 100) * Math.sqrt(30 / 252)).toFixed(2),
          )
        : null;

    return {
      symbol: upper,
      currentPrice: Number(currentPrice.toFixed(2)),
      currentIV: currentIv,
      currentHV30: currentHv30,
      ivVsHvRatio:
        currentIv != null && currentHv30 > 0
          ? Number((currentIv / currentHv30).toFixed(2))
          : null,
      ivRank,
      ivPercentile,
      hv52wHigh,
      hv52wLow,
      interpretation: interpretIvRank(ivRank),
      expectedMove30d,
      expectedMovePct30d:
        expectedMove30d != null
          ? Number(((expectedMove30d / currentPrice) * 100).toFixed(1))
          : null,
      recommendation: ivRecommendation(ivRank),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[iv_rank] failed", { symbol: upper, error: message });
    return { symbol: upper, error: message };
  }
}

/**
 * IV rank and percentile vs 52-week historical volatility range.
 */
export async function getIvRank(
  symbols: string[],
  lookbackDays: number,
): Promise<IvRankResponse> {
  const key = `iv-rank:${symbols.join(",")}:${lookbackDays}`;
  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    key,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings: string[] = [];
      const results: SymbolIvRank[] = [];
      for (const symbol of symbols) {
        results.push(await computeSymbolIvRank(symbol, lookbackDays));
      }
      return { results, warnings };
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: "yfinance",
    dataFreshness: fromCache ? "cached" : "fresh",
    warnings: data.warnings,
    cached: fromCache,
    cachedAt,
    results: data.results,
  };
}
