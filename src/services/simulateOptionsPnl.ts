import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { fetchYahooIntradayChart } from "./yahooChart.js";
import {
  daysToExpiration,
  fetchYahooOptionsChain,
  type YahooOptionContract,
} from "./yahooOptionsChain.js";
import { expirationDateToUnix } from "./robinhoodOptions.js";
import { logger } from "../utils/logger.js";
import {
  blackScholesPrice,
  daysBetween,
  generateDateScenarios,
  generatePnlSummary,
  generatePriceScenarios,
} from "../utils/blackScholes.js";
import type { OptionLegType } from "../utils/optionsAnalysis.js";
import type { SimulateOptionsPnlResponse } from "../types/marketResearch.js";

const RISK_FREE_RATE = 0.053;
const DEFAULT_IV = 0.5;
const SIMULATE_WARNINGS = [
  "15-min delay on price data. Black-Scholes is theoretical — actual option prices may differ due to skew and liquidity.",
];

function findIvAtStrike(
  contracts: YahooOptionContract[],
  strike: number,
  currentPrice: number,
): number | null {
  if (contracts.length === 0) {
    return null;
  }

  let best: YahooOptionContract | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const contract of contracts) {
    const contractStrike = contract.strike;
    if (contractStrike == null) {
      continue;
    }
    const distance = Math.abs(contractStrike - strike);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = contract;
    }
  }

  const iv = best?.impliedVolatility;
  if (iv != null && iv > 0) {
    return iv;
  }

  for (const contract of contracts) {
    const contractStrike = contract.strike;
    const contractIv = contract.impliedVolatility;
    if (
      contractStrike == null ||
      contractIv == null ||
      contractIv <= 0 ||
      contractStrike < currentPrice * 0.97 ||
      contractStrike > currentPrice * 1.03
    ) {
      continue;
    }
    return contractIv;
  }

  return null;
}

async function resolveCurrentIv(
  symbol: string,
  optionType: OptionLegType,
  strike: number,
  expiration: string,
  currentPrice: number,
): Promise<number> {
  try {
    const expirationTs = expirationDateToUnix(expiration);
    const chain = await fetchYahooOptionsChain(symbol, expirationTs);
    const block = chain?.options?.[0];
    if (!block) {
      return DEFAULT_IV;
    }
    const contracts = optionType === "call" ? block.calls ?? [] : block.puts ?? [];
    return findIvAtStrike(contracts, strike, currentPrice) ?? DEFAULT_IV;
  } catch {
    return DEFAULT_IV;
  }
}

/**
 * Simulate options P&L across price and date scenarios using Black-Scholes.
 */
export async function simulateOptionsPnl(
  symbol: string,
  optionType: OptionLegType,
  strike: number,
  expiration: string,
  premiumPaid: number,
  contracts: number,
  priceScenariosInput?: number[],
  dateScenariosInput?: string[],
): Promise<SimulateOptionsPnlResponse> {
  const upper = symbol.toUpperCase();
  const cacheKey = [
    "simulate-pnl",
    upper,
    optionType,
    strike,
    expiration,
    premiumPaid,
    contracts,
    priceScenariosInput?.join(",") ?? "auto",
    dateScenariosInput?.join(",") ?? "auto",
  ].join(":");

  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    cacheKey,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings = [...SIMULATE_WARNINGS];

      try {
        const { bars } = await fetchYahooIntradayChart(upper, "1m");
        const currentPrice = bars.at(-1)?.close;
        if (currentPrice == null || currentPrice <= 0) {
          return { error: `No price data for ${upper}`, warnings };
        }

        const daysToExp = daysToExpiration(expiration);
        if (daysToExp < 0) {
          return { error: `Expiration ${expiration} is in the past`, warnings };
        }

        const currentIv = await resolveCurrentIv(
          upper,
          optionType,
          strike,
          expiration,
          currentPrice,
        );

        const priceScenarios = generatePriceScenarios(currentPrice, priceScenariosInput);
        const dateScenarios = generateDateScenarios(
          expiration,
          daysToExp,
          dateScenariosInput,
        );
        const totalCost = Number((premiumPaid * 100 * contracts).toFixed(2));

        const pnlMatrix = dateScenarios.map((simDate) => {
          const daysRemaining = daysBetween(simDate, expiration);
          const timeYears = daysRemaining / 365;
          const ivFactor = daysRemaining < 7 ? 0.7 : 1;
          const adjustedIv = currentIv * ivFactor;

          const scenarios = priceScenarios.map((stockPrice) => {
            const optionValue = blackScholesPrice(
              stockPrice,
              strike,
              timeYears,
              RISK_FREE_RATE,
              adjustedIv,
              optionType,
            );
            const pnlPerShare = Number((optionValue - premiumPaid).toFixed(4));
            const pnlPerContract = Number((pnlPerShare * 100).toFixed(2));
            const totalPnl = Number((pnlPerContract * contracts).toFixed(2));
            const pnlPct =
              totalCost > 0 ? Number(((totalPnl / totalCost) * 100).toFixed(1)) : 0;

            return {
              stockPrice,
              stockChangePct: Number(
                (((stockPrice - currentPrice) / currentPrice) * 100).toFixed(1),
              ),
              optionValue,
              pnlPerShare,
              pnlPerContract,
              totalPnl,
              pnlPct,
              outcome:
                totalPnl > 0 ? ("profit" as const) : totalPnl < 0 ? ("loss" as const) : ("breakeven" as const),
            };
          });

          return {
            date: simDate,
            daysRemaining,
            scenarios,
          };
        });

        let theoreticalBreakeven: number;
        let theoreticalBreakevenPct: number;
        if (optionType === "call") {
          theoreticalBreakeven = Number((strike + premiumPaid).toFixed(2));
          theoreticalBreakevenPct = Number(
            (((theoreticalBreakeven - currentPrice) / currentPrice) * 100).toFixed(2),
          );
        } else {
          theoreticalBreakeven = Number((strike - premiumPaid).toFixed(2));
          theoreticalBreakevenPct = Number(
            (((currentPrice - theoreticalBreakeven) / currentPrice) * 100).toFixed(2),
          );
        }

        const maxLoss = Number((-totalCost).toFixed(2));
        const maxProfit =
          optionType === "call"
            ? ("unlimited" as const)
            : Number((strike * 100 * contracts - totalCost).toFixed(2));

        const summary = generatePnlSummary(
          optionType,
          strike,
          premiumPaid,
          contracts,
          totalCost,
          theoreticalBreakeven,
          theoreticalBreakevenPct,
          daysToExp,
          currentIv,
        );

        return {
          currentStockPrice: Number(currentPrice.toFixed(4)),
          daysToExpiration: daysToExp,
          totalCostPaid: totalCost,
          currentIV: Number((currentIv * 100).toFixed(1)),
          keyMetrics: {
            theoreticalBreakeven,
            breakevenPctMove: theoreticalBreakevenPct,
            maxLoss,
            maxLossNote:
              "Maximum loss is 100% of premium paid if option expires worthless",
            maxProfit,
            maxProfitNote:
              optionType === "call"
                ? "For calls: unlimited upside."
                : "For puts: capped at strike going to zero.",
          },
          pnlMatrix,
          summary,
          warnings,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[simulate_options_pnl] failed", { symbol: upper, error: message });
        return { error: message, warnings };
      }
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: "yfinance + Black-Scholes",
    dataFreshness: fromCache ? "cached" : "delayed",
    warnings: data.warnings ?? SIMULATE_WARNINGS,
    cached: fromCache,
    cachedAt,
    symbol: upper,
    optionType,
    strike,
    expiration,
    daysToExpiration: data.daysToExpiration ?? daysToExpiration(expiration),
    currentStockPrice: data.currentStockPrice ?? null,
    premiumPaid,
    contracts,
    totalCostPaid: data.totalCostPaid ?? Number((premiumPaid * 100 * contracts).toFixed(2)),
    currentIV: data.currentIV ?? null,
    riskFreeRate: RISK_FREE_RATE,
    keyMetrics: data.keyMetrics ?? null,
    pnlMatrix: data.pnlMatrix ?? [],
    summary: data.summary ?? "",
    error: data.error,
  };
}
