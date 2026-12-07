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
  /** Time-adjusted volume vs the pace expected by this minute. Null in the first 20 minutes. */
  volumeRatio: number | null;
  /** Same value as volumeRatio. Named so the adjustment is explicit. */
  volumeRatioTimeAdjusted: number | null;
  /** Today's volume divided by the 20-day full-session average, with no time adjustment. */
  volumeVsFullDayAvg: number | null;
  volumeRatioNote: string | null;
  bias: "bullish" | "neutral" | "bearish";
  usingPriorSession: boolean;
  error?: string;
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
  sessionLabel: string;
  asOf: string | null;
  usingPriorSession: boolean;
  defensiveAvg: number | null;
  growthAvg: number | null;
  cyclicalAvg: number | null;
  spread: number | null;
}

export interface TickerNewsArticle {
  headline: string;
  source: string;
  publishedAt: string;
  url: string;
  sentiment: "positive" | "negative" | "neutral";
  summary: string;
  /** Set when the source tags this symbol as the article's primary subject. */
  primarySymbol?: string | null;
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

export type SocialSentimentSource = "reddit" | "stocktwits" | "twitter";
export type SocialSentimentLabel = "bullish" | "bearish" | "neutral";
export type SocialSentimentOrigin = "user_tag" | "keyword" | "none";
export type SocialConfidence = "low" | "medium" | "high";
export type SocialOverallSentiment = SocialSentimentLabel | "insufficient data";

export interface RedditSocialMention {
  source: "reddit";
  subreddit: string;
  title: string;
  score: number;
  upvoteRatio: number;
  numComments: number;
  url: string;
  createdAt: string;
  sentiment: SocialSentimentLabel;
  sentimentSource: SocialSentimentOrigin;
  countedInStats?: boolean;
}

export interface StocktwitsSocialMention {
  source: "stocktwits";
  text: string;
  likes: number;
  createdAt: string;
  sentiment: SocialSentimentLabel;
  sentimentSource: SocialSentimentOrigin;
  countedInStats?: boolean;
}

export interface TwitterSocialMention {
  source: "twitter";
  text: string;
  likes: number;
  retweets: number;
  createdAt: string;
  sentiment: SocialSentimentLabel;
  sentimentSource: SocialSentimentOrigin;
  countedInStats?: boolean;
}

export type SocialMention =
  | RedditSocialMention
  | StocktwitsSocialMention
  | TwitterSocialMention;

export interface SocialBotReasons {
  promo: number;
  article: number;
  template: number;
  newAccount: number;
  automated: number;
  repeated: number;
}

export interface SocialSentimentSummary {
  symbol: string;
  totalMentions: number;
  fetchedCount?: number;
  cleanedPosts?: number;
  duplicatesRemoved?: number;
  offTopicRemoved?: number;
  botRemoved?: number;
  botReasons?: SocialBotReasons;
  distinctAuthors?: number;
  bullishPct?: number;
  bearishPct?: number;
  neutralPct?: number;
  taggedCount?: number;
  taggedBullishPct?: number | null;
  taggedBearishPct?: number | null;
  taggedConfidence?: SocialConfidence;
  taggedNote?: string | null;
  confidence?: SocialConfidence;
  overallSentiment?: SocialOverallSentiment;
  requestedLookbackHours?: number;
  coverageHours?: number;
  coverageNote?: string | null;
  engagementScore?: number;
  wsbMentions?: number;
  buzzLevel?: "high" | "medium" | "low";
  topPost?: SocialMention | null;
}

export interface SymbolSocialSentiment {
  symbol: string;
  summary: SocialSentimentSummary;
  mentions: SocialMention[];
  error?: string;
}

export interface SocialSentimentResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  lookbackHours: number;
  requestedLookbackHours: number;
  sourcesSkipped: SocialSentimentSource[];
  results: SymbolSocialSentiment[];
}

export type OptionChainType = "call" | "put" | "both";

export interface OptionChainCandidate {
  symbol: string;
  type: "call" | "put";
  expiration: string;
  daysToExpiration: number;
  strike: number;
  bid: number;
  ask: number;
  mid: number;
  costPerContract: number;
  impliedVolatility: number;
  delta: number;
  breakeven: number;
  breakevenPctMove: number;
  thetaPerDayPerContract: number;
  volume: number;
  openInterest: number;
  probabilityOfProfit: number;
  rrScore: number;
  interpretation: string;
}

export interface AnalyzeOptionsChainResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  symbol: string;
  optionType: OptionChainType;
  expirationRange: string;
  currentPrice: number | null;
  totalCandidates: number;
  topCandidates: OptionChainCandidate[];
  error?: string;
}

export type IvConfidence = "high" | "low";

export interface SymbolIvRank {
  symbol: string;
  /** Live underlying price (Yahoo regularMarketPrice / yfinance fast_info last_price). */
  currentPrice?: number | null;
  /** Average ATM implied volatility in percent. Null when quotes fail validation. */
  currentIV?: number | null;
  currentHV30?: number;
  /** currentIV / currentHV30. Null when IV is missing or HV is zero. */
  ivVsHvRatio?: number | null;
  /**
   * Percentile of currentHV30 inside its own lookback history (default 1 year).
   * Historical volatility, not an IV rank or IV percentile.
   */
  hvPercentile1y?: number | null;
  contractsUsed?: number;
  expirationUsed?: string | null;
  /** "high" at 8+ valid contracts, "low" at 4–7, otherwise null. */
  confidence?: IvConfidence | null;
  /** price * (IV/100) * sqrt(daysToExpiration / 365). Null when IV is invalid. */
  expectedMove?: number | null;
  recommendation?: string;
  error?: string;
}

export interface IvRankResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  results: SymbolIvRank[];
}

export type PnlOutcome = "profit" | "loss" | "breakeven";

export interface PnlScenario {
  stockPrice: number;
  stockChangePct: number;
  optionValue: number;
  pnlPerShare: number;
  pnlPerContract: number;
  totalPnl: number;
  pnlPct: number;
  outcome: PnlOutcome;
}

export interface PnlMatrixRow {
  date: string;
  daysRemaining: number;
  scenarios: PnlScenario[];
}

export interface SimulateOptionsKeyMetrics {
  theoreticalBreakeven: number;
  breakevenPctMove: number;
  maxLoss: number;
  maxLossNote: string;
  maxProfit: number | "unlimited";
  maxProfitNote: string;
}

export interface SimulateOptionsPnlResponse {
  timestamp: string;
  source: string;
  dataFreshness: DataFreshness;
  warnings: string[];
  cached?: boolean;
  cachedAt?: string | null;
  symbol: string;
  optionType: "call" | "put";
  strike: number;
  expiration: string;
  daysToExpiration: number;
  currentStockPrice: number | null;
  premiumPaid: number;
  contracts: number;
  totalCostPaid: number;
  currentIV: number | null;
  riskFreeRate: number;
  keyMetrics: SimulateOptionsKeyMetrics | null;
  pnlMatrix: PnlMatrixRow[];
  summary: string;
  error?: string;
}
