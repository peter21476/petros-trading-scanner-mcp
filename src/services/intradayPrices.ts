import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { fetchYahooIntradayChart } from "./yahooChart.js";
import { logger } from "../utils/logger.js";
import {
  buildIntradaySummary,
  toIntradayBars,
} from "../utils/intradayMath.js";
import type {
  IntradayInterval,
  IntradayPricesResponse,
  SymbolIntradayPrices,
} from "../types/marketResearch.js";

const INTRADAY_WARNING =
  "Intraday data from yfinance — 15-min delay during market hours.";

async function fetchSymbolIntraday(
  symbol: string,
  interval: IntradayInterval,
  lookbackBars: number,
): Promise<SymbolIntradayPrices> {
  const upper = symbol.toUpperCase();

  try {
    logger.info("[intraday_prices] fetching yfinance intraday", {
      symbol: upper,
      interval,
      lookbackBars,
    });

    const { bars: rawBars } = await fetchYahooIntradayChart(upper, interval);
    if (rawBars.length === 0) {
      return {
        symbol: upper,
        interval,
        error: "No intraday data returned",
      };
    }

    const trimmed = toIntradayBars(rawBars).slice(-lookbackBars);
    return {
      symbol: upper,
      interval,
      bars: trimmed,
      summary: buildIntradaySummary(trimmed),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[intraday_prices] yfinance fetch failed", {
      symbol: upper,
      error: message,
    });
    return {
      symbol: upper,
      interval,
      error: `yfinance fetch failed: ${message}`,
    };
  }
}

/**
 * Intraday OHLCV bars at 1m, 5m, or 15m with summary stats and reversal detection.
 */
export async function getIntradayPrices(
  symbols: string[],
  interval: IntradayInterval,
  lookbackBars: number,
): Promise<IntradayPricesResponse> {
  const key = `intraday:${symbols.join(",")}:${interval}:${lookbackBars}`;
  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    key,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings: string[] = [INTRADAY_WARNING];
      const results: SymbolIntradayPrices[] = [];

      for (const symbol of symbols) {
        results.push(await fetchSymbolIntraday(symbol, interval, lookbackBars));
      }

      return { warnings, results };
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: "yfinance",
    dataFreshness: fromCache ? "cached" : "delayed",
    warnings: data.warnings,
    cached: fromCache,
    cachedAt,
    interval,
    results: data.results,
  };
}
