import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { fetchYahooIntradayChart } from "./yahooChart.js";
import { logger } from "../utils/logger.js";
import {
  quoteSnapshotFromBars,
  toIntradayBars,
} from "../utils/intradayMath.js";
import type {
  IntradayInterval,
  PriceAlertInput,
  PriceAlertResult,
  PriceAlertsResponse,
} from "../types/marketResearch.js";

const ALERTS_WARNING = "15-min delay — verify prices before acting.";

interface QuoteSnapshot {
  currentPrice: number;
  openPrice: number;
  volume: number;
  avgVolume: number;
}

async function fetchQuoteSnapshot(
  symbol: string,
  interval: IntradayInterval,
): Promise<QuoteSnapshot | null> {
  const upper = symbol.toUpperCase();
  try {
    const { bars } = await fetchYahooIntradayChart(upper, interval);
    return quoteSnapshotFromBars(toIntradayBars(bars));
  } catch (error) {
    logger.warn("[price_alerts] quote fetch failed", {
      symbol: upper,
      error: String(error),
    });
    return null;
  }
}

function evaluateAlert(
  alert: PriceAlertInput,
  quote: QuoteSnapshot,
): PriceAlertResult {
  const current = quote.currentPrice;
  const openPrice = quote.openPrice;
  const pctChange =
    openPrice !== 0 ? ((current - openPrice) / openPrice) * 100 : 0;
  const volumeSpike = quote.avgVolume > 0 ? quote.volume / quote.avgVolume : 0;

  let fired = false;
  let actualValue: number | null = null;

  switch (alert.condition) {
    case "above":
      fired = current > alert.value;
      actualValue = current;
      break;
    case "below":
      fired = current < alert.value;
      actualValue = current;
      break;
    case "percent_change_above":
      fired = pctChange > alert.value;
      actualValue = Number(pctChange.toFixed(2));
      break;
    case "percent_change_below":
      fired = pctChange < alert.value;
      actualValue = Number(pctChange.toFixed(2));
      break;
    case "volume_spike":
      fired = volumeSpike > alert.value;
      actualValue = Number(volumeSpike.toFixed(2));
      break;
  }

  return {
    symbol: alert.symbol.toUpperCase(),
    condition: alert.condition,
    threshold: alert.value,
    actualValue,
    currentPrice: current,
    note: alert.note ?? "",
    triggered: fired,
  };
}

/**
 * Check user-defined price alerts against yfinance intraday quotes.
 */
export async function monitorPriceAlerts(
  alerts: PriceAlertInput[],
  interval: IntradayInterval = "5m",
): Promise<PriceAlertsResponse> {
  const alertKey = alerts
    .map((alert) => `${alert.symbol}:${alert.condition}:${alert.value}`)
    .join("|");
  const key = `price-alerts:${interval}:${alertKey}`;

  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    key,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings: string[] = [ALERTS_WARNING];
      const uniqueSymbols = [...new Set(alerts.map((alert) => alert.symbol.toUpperCase()))];
      const quotes = new Map<string, QuoteSnapshot>();

      for (const symbol of uniqueSymbols) {
        const quote = await fetchQuoteSnapshot(symbol, interval);
        if (quote) {
          quotes.set(symbol, quote);
        } else {
          warnings.push(`No intraday quote available for ${symbol}`);
        }
      }

      const triggered: PriceAlertResult[] = [];
      const notTriggered: PriceAlertResult[] = [];

      for (const alert of alerts) {
        const quote = quotes.get(alert.symbol.toUpperCase());
        if (!quote) {
          continue;
        }
        const result = evaluateAlert(alert, quote);
        if (result.triggered) {
          triggered.push(result);
        } else {
          notTriggered.push(result);
        }
      }

      return {
        warnings,
        triggered,
        notTriggered,
        totalAlerts: alerts.length,
      };
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: "yfinance",
    dataFreshness: fromCache ? "cached" : "delayed",
    warnings: data.warnings,
    cached: fromCache,
    cachedAt,
    summary: {
      totalAlerts: data.totalAlerts,
      triggered: data.triggered.length,
      notTriggered: data.notTriggered.length,
    },
    triggered: data.triggered,
    notTriggered: data.notTriggered,
  };
}
