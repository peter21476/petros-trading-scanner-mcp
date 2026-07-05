import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { fetchYahooIntradayChart } from "./yahooChart.js";
import {
  fetchOptionsChainsInRange,
  type YahooOptionContract,
} from "./yahooOptionsChain.js";
import { logger } from "../utils/logger.js";
import {
  approximateDelta,
  interpretContract,
  type OptionLegType,
} from "../utils/optionsAnalysis.js";
import type {
  AnalyzeOptionsChainResponse,
  OptionChainCandidate,
  OptionChainType,
} from "../types/marketResearch.js";

const ANALYZE_WARNING = "15-min delay — verify before trading";

function isValidNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

async function resolveCurrentPrice(
  symbol: string,
  chainPrice: number | null,
): Promise<number | null> {
  if (chainPrice != null && chainPrice > 0) {
    return chainPrice;
  }
  const { bars } = await fetchYahooIntradayChart(symbol, "1m");
  const last = bars.at(-1)?.close;
  return last != null && last > 0 ? last : null;
}

function analyzeContract(
  symbol: string,
  contractType: OptionLegType,
  row: YahooOptionContract,
  expiration: string,
  daysToExp: number,
  currentPrice: number,
  minDelta: number,
  maxDelta: number,
): OptionChainCandidate | null {
  try {
    const strike = row.strike;
    const ask = row.ask;
    const bid = row.bid;
    const iv = row.impliedVolatility ?? 0;
    const volume = Math.round(row.volume ?? 0);
    const openInterest = Math.round(row.openInterest ?? 0);

    if (!isValidNumber(strike) || !isValidNumber(ask) || ask <= 0 || volume < 10) {
      return null;
    }

    const bidVal = isValidNumber(bid) ? bid : 0;
    const mid = Number(((bidVal + ask) / 2).toFixed(4));

    let delta = approximateDelta(contractType, strike, currentPrice, row);
    const absDelta = Math.abs(delta);

    if (!(minDelta <= absDelta && absDelta <= maxDelta)) {
      return null;
    }

    const costPerContract = Number((ask * 100).toFixed(2));

    let breakeven: number;
    let breakevenPct: number;
    if (contractType === "call") {
      breakeven = Number((strike + ask).toFixed(2));
      breakevenPct = Number(
        (((breakeven - currentPrice) / currentPrice) * 100).toFixed(2),
      );
    } else {
      breakeven = Number((strike - ask).toFixed(2));
      breakevenPct = Number(
        (((currentPrice - breakeven) / currentPrice) * 100).toFixed(2),
      );
    }

    const intrinsic =
      contractType === "call"
        ? Math.max(0, currentPrice - strike)
        : Math.max(0, strike - currentPrice);
    const timeValue = Math.max(0, mid - intrinsic);
    const thetaPerDay = Number(
      ((timeValue / Math.max(daysToExp, 1)) * 100).toFixed(2),
    );

    const pop =
      contractType === "call"
        ? Number((absDelta * 100).toFixed(1))
        : Number(((1 - absDelta) * 100).toFixed(1));

    const liquidityScore =
      openInterest > 0 ? Math.min(10, (volume / openInterest) * 5) : 1;
    const thetaPenalty = (thetaPerDay / Math.max(costPerContract, 1)) * 1000;
    const rrScore = Number(
      (absDelta * 10 - thetaPenalty + liquidityScore - iv * 5).toFixed(2),
    );

    return {
      symbol,
      type: contractType,
      expiration,
      daysToExpiration: daysToExp,
      strike: Number(strike.toFixed(4)),
      bid: Number(bidVal.toFixed(4)),
      ask: Number(ask.toFixed(4)),
      mid,
      costPerContract,
      impliedVolatility: Number((iv * 100).toFixed(1)),
      delta: Number(delta.toFixed(3)),
      breakeven,
      breakevenPctMove: breakevenPct,
      thetaPerDayPerContract: thetaPerDay,
      volume,
      openInterest,
      probabilityOfProfit: pop,
      rrScore,
      interpretation: interpretContract(
        contractType,
        strike,
        currentPrice,
        daysToExp,
        absDelta,
        iv,
        breakevenPct,
      ),
    };
  } catch {
    return null;
  }
}

/**
 * Rank and interpret options chain trade candidates via yfinance (Yahoo Finance).
 */
export async function analyzeOptionsChain(
  symbol: string,
  optionType: OptionChainType,
  minExpiryDays: number,
  maxExpiryDays: number,
  minDelta: number,
  maxDelta: number,
): Promise<AnalyzeOptionsChainResponse> {
  const upper = symbol.toUpperCase();
  const key = `analyze-chain:${upper}:${optionType}:${minExpiryDays}:${maxExpiryDays}:${minDelta}:${maxDelta}`;

  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    key,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings: string[] = [ANALYZE_WARNING];

      try {
        const { underlyingPrice, expirations, warnings: chainWarnings } =
          await fetchOptionsChainsInRange(upper, minExpiryDays, maxExpiryDays);
        warnings.push(...chainWarnings);

        const currentPrice = await resolveCurrentPrice(upper, underlyingPrice);
        if (currentPrice == null) {
          return {
            error: `No price data for ${upper}`,
            warnings,
          };
        }

        if (expirations.length === 0) {
          return {
            error: `No expirations found between ${minExpiryDays} and ${maxExpiryDays} days`,
            currentPrice,
            warnings,
          };
        }

        const candidates: OptionChainCandidate[] = [];

        for (const exp of expirations) {
          const types: OptionLegType[] = [];
          if (optionType === "call" || optionType === "both") {
            types.push("call");
          }
          if (optionType === "put" || optionType === "both") {
            types.push("put");
          }

          for (const leg of types) {
            const rows = leg === "call" ? exp.calls : exp.puts;
            for (const row of rows) {
              const item = analyzeContract(
                upper,
                leg,
                row,
                exp.expiration,
                exp.daysToExpiration,
                currentPrice,
                minDelta,
                maxDelta,
              );
              if (item) {
                candidates.push(item);
              }
            }
          }
        }

        candidates.sort((a, b) => b.rrScore - a.rrScore);

        return {
          currentPrice: Number(currentPrice.toFixed(4)),
          totalCandidates: candidates.length,
          topCandidates: candidates.slice(0, 10),
          warnings,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[analyze_options_chain] failed", { symbol: upper, error: message });
        return { error: message, warnings };
      }
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: "yfinance",
    dataFreshness: fromCache ? "cached" : "delayed",
    warnings: data.warnings ?? [ANALYZE_WARNING],
    cached: fromCache,
    cachedAt,
    symbol: upper,
    optionType,
    expirationRange: `${minExpiryDays}-${maxExpiryDays} days`,
    currentPrice: data.currentPrice ?? null,
    totalCandidates: data.totalCandidates ?? 0,
    topCandidates: data.topCandidates ?? [],
    error: data.error,
  };
}
