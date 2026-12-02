import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { fetchYahooChart } from "./yahooChart.js";
import {
  daysToExpiration,
  fetchYahooOptionsChain,
  formatExpirationDate,
  yahooLastPrice,
  type YahooOptionsResult,
} from "./yahooOptionsChain.js";
import { logger } from "../utils/logger.js";
import {
  expectedMoveFromIv,
  firstExpirationInWindow,
  IV_UNRELIABLE_WARNING,
  ivVsHvRecommendation,
  percentileBelow,
  rollingHistoricalVolatility,
  summarizeReliableAtmIv,
} from "../utils/optionsAnalysis.js";
import type { IvRankResponse, SymbolIvRank } from "../types/marketResearch.js";

interface SymbolIvComputation {
  result: SymbolIvRank;
  warning?: string;
}

interface ValidatedIv {
  currentIV: number | null;
  contractsUsed: number;
  expirationUsed: string | null;
  daysToExpiration: number | null;
  confidence: "high" | "low" | null;
}

function emptyIv(): ValidatedIv {
  return {
    currentIV: null,
    contractsUsed: 0,
    expirationUsed: null,
    daysToExpiration: null,
    confidence: null,
  };
}

async function fetchValidatedIv(
  symbol: string,
  base: YahooOptionsResult | null,
  livePrice: number,
): Promise<ValidatedIv> {
  if (!base?.expirationDates?.length) {
    return emptyIv();
  }

  const selected = firstExpirationInWindow(
    base.expirationDates.map((expirationTs) => {
      const expiration = formatExpirationDate(expirationTs);
      return {
        expirationTs,
        expiration,
        daysToExpiration: daysToExpiration(expiration),
      };
    }),
  );
  if (!selected) {
    return emptyIv();
  }

  const chain =
    base.expirationDates[0] === selected.expirationTs && base.options?.[0]
      ? base
      : await fetchYahooOptionsChain(symbol, selected.expirationTs);
  const block = chain?.options?.[0];
  const contracts = [...(block?.calls ?? []), ...(block?.puts ?? [])];
  const sample = summarizeReliableAtmIv(contracts, livePrice);

  return {
    currentIV: sample.currentIV,
    contractsUsed: sample.contractsUsed,
    expirationUsed: selected.expiration,
    daysToExpiration: selected.daysToExpiration,
    confidence: sample.confidence,
  };
}

async function computeSymbolIvRank(
  symbol: string,
  lookbackDays: number,
): Promise<SymbolIvComputation> {
  const upper = symbol.toUpperCase();

  try {
    const [chart, chain] = await Promise.all([
      fetchYahooChart(upper, "1y", "1d"),
      fetchYahooOptionsChain(upper),
    ]);

    const trimmed = chart.bars.slice(-lookbackDays);
    if (trimmed.length < 30) {
      return { result: { symbol: upper, error: "Insufficient historical data" } };
    }

    const closes = trimmed.map((bar) => bar.close);
    const hvSeries = rollingHistoricalVolatility(closes, 30).filter((value) =>
      Number.isFinite(value),
    );

    if (hvSeries.length === 0) {
      return { result: { symbol: upper, error: "Could not compute historical volatility" } };
    }

    const currentHvRaw = hvSeries.at(-1)!;
    const currentHv30 = Number(currentHvRaw.toFixed(2));
    // Percentile of current 30-day HV inside this symbol's own history.
    // Labeled historical volatility — this is not an IV rank or IV percentile.
    const hvPercentile1y = Number(percentileBelow(hvSeries, currentHvRaw).toFixed(1));

    // TODO: A true IV rank needs daily IV snapshots stored in Postgres or Redis
    // (Heroku's filesystem is ephemeral). Do not build it now.
    const livePrice = yahooLastPrice(chain);
    const iv =
      livePrice == null ? emptyIv() : await fetchValidatedIv(upper, chain, livePrice);

    const ivVsHvRatio =
      iv.currentIV != null && currentHv30 > 0
        ? Number((iv.currentIV / currentHv30).toFixed(2))
        : null;
    const expectedMove =
      iv.currentIV != null && livePrice != null && iv.daysToExpiration != null
        ? expectedMoveFromIv(livePrice, iv.currentIV, iv.daysToExpiration)
        : null;

    const warning =
      iv.currentIV == null ? `${upper}: ${IV_UNRELIABLE_WARNING}` : undefined;

    return {
      warning,
      result: {
        symbol: upper,
        currentPrice: livePrice == null ? null : Number(livePrice.toFixed(2)),
        currentIV: iv.currentIV,
        currentHV30: currentHv30,
        ivVsHvRatio,
        hvPercentile1y,
        contractsUsed: iv.contractsUsed,
        expirationUsed: iv.expirationUsed,
        confidence: iv.confidence,
        expectedMove,
        recommendation: ivVsHvRecommendation(ivVsHvRatio, iv.confidence),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[iv_rank] failed", { symbol: upper, error: message });
    return { result: { symbol: upper, error: message } };
  }
}

/**
 * ATM implied volatility versus 30-day historical volatility.
 * hvPercentile1y ranks current HV inside its own history. It is not IV rank.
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
        const computed = await computeSymbolIvRank(symbol, lookbackDays);
        results.push(computed.result);
        if (computed.warning) {
          warnings.push(computed.warning);
        }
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
