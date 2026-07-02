import type { DataFreshness } from "./market.js";

export type PricePeriod = "1d" | "5d" | "1mo" | "3mo" | "6mo" | "1y";
export type PriceInterval = "5m" | "15m" | "1h" | "1d";
export type IntradayInterval = "1m" | "5m" | "15m";
export type ChartInterval = PriceInterval | IntradayInterval;
export type IndicatorInterval = "1h" | "1d";

export interface OhlcvBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface HistoricalPriceSummary {
  currentPrice: number | null;
  sma20: number | null;
  sma50: number | null;
  distanceFromSma20Pct: number | null;
  distanceFromSma50Pct: number | null;
  week52High: number | null;
  week52Low: number | null;
}

/** @deprecated Use HistoricalPriceSummary */
export interface HistoricalPriceMetrics {
  sma20: number | null;
  sma50: number | null;
  distanceFromSma20Percent: number | null;
  distanceFromSma50Percent: number | null;
  week52High: number | null;
  week52Low: number | null;
  distanceFrom52WeekHighPercent: number | null;
  distanceFrom52WeekLowPercent: number | null;
}

export interface SymbolHistoricalPrices {
  symbol: string;
  period: PricePeriod;
  interval: PriceInterval;
  bars?: OhlcvBar[];
  summary?: HistoricalPriceSummary;
  error?: string;
}

export interface HistoricalPricesResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  results: SymbolHistoricalPrices[];
}

export interface TechnicalIndicatorValues {
  rsi14: number | null;
  rsiInterpretation: string;
  macd: {
    value: number | null;
    signal: number | null;
    histogram: number | null;
    interpretation: string;
  };
  bollingerBands: {
    upper: number | null;
    mid: number | null;
    lower: number | null;
    interpretation: string;
  };
  volumeRatio20Day: number | null;
  volumeInterpretation: string;
}

export interface TechnicalIndicatorsResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  symbol: string;
  interval: IndicatorInterval;
  indicators: TechnicalIndicatorValues;
}

export interface SectorRotationItem {
  name: string;
  etf: string;
  changePercent: number | null;
  volumeRatio: number | null;
  bias: "bullish" | "neutral" | "bearish";
}

export interface SectorRotationResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  sectors: SectorRotationItem[];
  rotationTheme: string;
}

export interface TickerNewsArticle {
  headline: string;
  source: string;
  publishedAt: string;
  url: string;
  sentiment: "positive" | "negative" | "neutral";
  summary: string;
}

export interface TickerNewsResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  symbol: string;
  articles: TickerNewsArticle[];
  sentimentScore: number;
}

export interface OptionsFlowItem {
  symbol: string;
  expiration: string;
  strike: number;
  type: "call" | "put";
  volume: number;
  openInterest: number;
  volumeOiRatio: number | null;
  ask?: number;
  premium: number;
  sentiment: "bullish" | "bearish";
  timestamp: string;
  unusual: boolean;
  source?: string;
}

export interface OptionsFlowResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  symbol: string | null;
  minPremium: number;
  flows: OptionsFlowItem[];
  note?: string;
}

export interface IntradayBar {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type IntradayTrend = "up" | "down" | "flat";
export type ReversalSignal = "bullish_reversal" | "bearish_reversal";

export interface IntradaySummary {
  currentPrice: number;
  openPrice: number | null;
  intradayChangePercent: number | null;
  intradayHigh: number;
  intradayLow: number;
  avgVolumePer5Min: number | null;
  lastBarVolume: number | null;
  volumeSpike: number | null;
  trend: IntradayTrend;
  reversalSignal: ReversalSignal | null;
}

export interface SymbolIntradayPrices {
  symbol: string;
  interval: IntradayInterval;
  bars?: IntradayBar[];
  summary?: IntradaySummary;
  error?: string;
}

export interface IntradayPricesResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  interval: IntradayInterval;
  results: SymbolIntradayPrices[];
}

export type PriceAlertCondition =
  | "above"
  | "below"
  | "percent_change_above"
  | "percent_change_below"
  | "volume_spike";

export interface PriceAlertInput {
  symbol: string;
  condition: PriceAlertCondition;
  value: number;
  note?: string;
}

export interface PriceAlertResult {
  symbol: string;
  condition: PriceAlertCondition;
  threshold: number;
  actualValue: number | null;
  currentPrice: number | null;
  note: string;
  triggered: boolean;
}

export interface PriceAlertsResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  summary: {
    totalAlerts: number;
    triggered: number;
    notTriggered: number;
  };
  triggered: PriceAlertResult[];
  notTriggered: PriceAlertResult[];
}
