import type {
  IntradayBar,
  IntradaySummary,
  OhlcvBar,
  ReversalSignal,
} from "../types/marketResearch.js";

/** Map Yahoo OHLCV bars to intraday bar shape with timestamp field. */
export function toIntradayBars(bars: OhlcvBar[]): IntradayBar[] {
  return bars.map((bar) => ({
    timestamp: bar.date,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  }));
}

/**
 * Detect V-shaped reversal or trend change in the last 6 bars.
 */
export function detectReversal(bars: IntradayBar[]): ReversalSignal | null {
  if (bars.length < 6) {
    return null;
  }

  const recent = bars.slice(-6);
  const closes = recent.map((bar) => bar.close);
  const mid = Math.floor(closes.length / 2);
  const firstHalfTrend = closes[mid]! - closes[0]!;
  const secondHalfTrend = closes.at(-1)! - closes[mid]!;

  if (firstHalfTrend < -0.5 && secondHalfTrend > 0.5) {
    return "bullish_reversal";
  }
  if (firstHalfTrend > 0.5 && secondHalfTrend < -0.5) {
    return "bearish_reversal";
  }
  return null;
}

/**
 * Compute intraday summary stats from trimmed bars.
 */
export function buildIntradaySummary(bars: IntradayBar[]): IntradaySummary {
  const closes = bars.map((bar) => bar.close);
  const volumes = bars.map((bar) => bar.volume);
  const current = closes.at(-1)!;
  const openPrice = bars[0]?.open ?? null;
  const intradayChangePercent =
    openPrice != null && openPrice !== 0
      ? Number((((current - openPrice) / openPrice) * 100).toFixed(2))
      : null;

  const priorVolumes = volumes.slice(0, -1);
  const avgPrior =
    priorVolumes.length > 0
      ? priorVolumes.reduce((sum, value) => sum + value, 0) / priorVolumes.length
      : null;
  const lastVolume = volumes.at(-1) ?? null;

  let trend: IntradaySummary["trend"] = "flat";
  if (closes.length > 1) {
    if (closes.at(-1)! > closes[0]!) {
      trend = "up";
    } else if (closes.at(-1)! < closes[0]!) {
      trend = "down";
    }
  }

  return {
    currentPrice: Number(current.toFixed(4)),
    openPrice: openPrice != null ? Number(openPrice.toFixed(4)) : null,
    intradayChangePercent,
    intradayHigh: Number(Math.max(...bars.map((bar) => bar.high)).toFixed(4)),
    intradayLow: Number(Math.min(...bars.map((bar) => bar.low)).toFixed(4)),
    avgVolumePer5Min:
      volumes.length > 0
        ? Math.round(volumes.reduce((sum, value) => sum + value, 0) / volumes.length)
        : null,
    lastBarVolume: lastVolume,
    volumeSpike:
      avgPrior != null && avgPrior > 0 && lastVolume != null
        ? Number((lastVolume / avgPrior).toFixed(2))
        : null,
    trend,
    reversalSignal: detectReversal(bars),
  };
}

export interface IntradayQuoteSnapshot {
  currentPrice: number;
  openPrice: number;
  volume: number;
  avgVolume: number;
}

/** Latest price/volume snapshot from intraday bars for alert checks. */
export function quoteSnapshotFromBars(bars: IntradayBar[]): IntradayQuoteSnapshot | null {
  if (bars.length === 0) {
    return null;
  }
  const volumes = bars.map((bar) => bar.volume);
  return {
    currentPrice: Number(bars.at(-1)!.close.toFixed(4)),
    openPrice: Number(bars[0]!.open.toFixed(4)),
    volume: volumes.at(-1)!,
    avgVolume: Math.round(volumes.reduce((sum, value) => sum + value, 0) / volumes.length),
  };
}
