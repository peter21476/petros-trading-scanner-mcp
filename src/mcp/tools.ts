import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  dailyBriefingInputSchema,
  earningsCalendarInputSchema,
  aggressiveWatchlistRankingsInputSchema,
  analyzeOptionsChainInputSchema,
  bestTradesTodayInputSchema,
  historicalPricesInputSchema,
  intradayPricesInputSchema,
  intradayDecisionCheckInputSchema,
  ivRankInputSchema,
  monitorPriceAlertsInputSchema,
  simulateOptionsPnlInputSchema,
  socialSentimentInputSchema,
  optionsFlowInputSchema,
  portfolioTradePlanInputSchema,
  positionReviewInputSchema,
  premarketMoversInputSchema,
  technicalIndicatorsInputSchema,
  tickerNewsInputSchema,
  tradeSetupInputSchema,
  watchlistSignalsInputSchema,
} from "./schemas.js";
import {
  getDailyBriefing,
  getEarningsCalendar,
  getFinvizSnapshot,
  getFutures,
  getMarketBreadth,
  getPositionReview,
  getPremarketMovers,
  getSemiconductorStrength,
  getWatchlistSignals,
} from "../services/marketData.js";
import {
  getAggressiveWatchlistRankings,
  getIntradayDecisionCheck,
  getPortfolioTradePlan,
  getTradeSetup,
} from "../services/tradingTools.js";
import { getBestTradesToday } from "../services/bestTradesToday.js";
import { getHistoricalPrices } from "../services/historicalPrices.js";
import { getIntradayPrices } from "../services/intradayPrices.js";
import { monitorPriceAlerts } from "../services/priceAlerts.js";
import { getSocialSentiment } from "../services/socialSentiment.js";
import { analyzeOptionsChain } from "../services/analyzeOptionsChain.js";
import { getIvRank } from "../services/ivRank.js";
import { simulateOptionsPnl } from "../services/simulateOptionsPnl.js";
import { getTechnicalIndicators } from "../services/technicalIndicators.js";
import { getSectorRotation } from "../services/sectorRotation.js";
import { getTickerNews } from "../services/tickerNews.js";
import { getOptionsFlow } from "../services/optionsFlow.js";
import { readServerVersion } from "../utils/serverVersion.js";

function withServerVersion(data: unknown): unknown {
  const serverVersion = readServerVersion();
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return { ...(data as Record<string, unknown>), serverVersion };
  }
  return { serverVersion, data };
}

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(withServerVersion(data), null, 2),
      },
    ],
  };
}

function errorResult(message: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(withServerVersion({ error: message }), null, 2),
      },
    ],
    isError: true as const,
  };
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "get_futures",
    {
      description:
        "Return current futures for Nasdaq 100, S&P 500, Dow, Russell 2000, crude oil, gold, and Bitcoin when available. A flat print is kept and marked stale when the other indexes moved. Read-only market research data.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(await getFutures());
      } catch (error) {
        return errorResult(`get_futures failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_premarket_movers",
    {
      description:
        "Return leaders, laggards, and most active stocks. Premarket uses MarketWatch with a Finviz fallback. The regular session uses Finviz screener signal lists. sessionLabel and source say which path ran.",
      inputSchema: {
        limit: premarketMoversInputSchema.shape.limit,
      },
    },
    async (input) => {
      try {
        const parsed = premarketMoversInputSchema.parse(input);
        return jsonResult(await getPremarketMovers(parsed.limit));
      } catch (error) {
        return errorResult(`get_premarket_movers failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_market_breadth",
    {
      description:
        "Return market breadth from Finviz: advancing/declining %, new highs/lows, and SMA50/SMA200 positioning.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(await getMarketBreadth());
      } catch (error) {
        return errorResult(`get_market_breadth failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_finviz_snapshot",
    {
      description:
        "Return a compact Finviz-style snapshot: top gainers/losers, new highs, unusual volume, major news, headlines, breadth, and futures.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(await getFinvizSnapshot());
      } catch (error) {
        return errorResult(`get_finviz_snapshot failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_earnings_calendar",
    {
      description: "Return upcoming earnings for the next N days (default 7) from Finviz.",
      inputSchema: {
        days: earningsCalendarInputSchema.shape.days,
      },
    },
    async (input) => {
      try {
        const parsed = earningsCalendarInputSchema.parse(input);
        return jsonResult(await getEarningsCalendar(parsed.days));
      } catch (error) {
        return errorResult(`get_earnings_calendar failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_watchlist_signals",
    {
      description:
        "Analyze a watchlist and return transparent scores (0-10), bias, reasons, and risk flags. Does not provide trade recommendations.",
      inputSchema: {
        symbols: watchlistSignalsInputSchema.shape.symbols,
      },
    },
    async (input) => {
      try {
        const parsed = watchlistSignalsInputSchema.parse(input);
        return jsonResult(await getWatchlistSignals(parsed.symbols));
      } catch (error) {
        return errorResult(`get_watchlist_signals failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_semiconductor_strength",
    {
      description:
        "Return semiconductor sector strength for NVDA, AMD, MU, AVGO, INTC, MRVL, WDC, TSM, AMAT, LRCX, SMCI with sector score, bias, confidence, leaders, laggards, and summary. Useful for SOXL workflow.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(await getSemiconductorStrength());
      } catch (error) {
        return errorResult(`get_semiconductor_strength failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_position_review",
    {
      description:
        "Review any open stock or ETF position with action (hold/add/trim/exit), confidence, thesis, strengths, and risks. Applies sector context for semiconductors and index/leveraged ETFs; general symbols use market bias and symbol signals. Research only — not a trade recommendation.",
      inputSchema: {
        symbol: positionReviewInputSchema.shape.symbol,
        costBasis: positionReviewInputSchema.shape.costBasis,
        currentValue: positionReviewInputSchema.shape.currentValue,
        portfolioContext: positionReviewInputSchema.shape.portfolioContext,
      },
    },
    async (input) => {
      try {
        const parsed = positionReviewInputSchema.parse(input);
        return jsonResult(await getPositionReview(parsed));
      } catch (error) {
        return errorResult(`get_position_review failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_daily_briefing",
    {
      description:
        "Return a complete market briefing with per-section source attribution, market bias confidence, ranked news with impact/sentiment, semiconductor strength, portfolio-aware notes, and suggested follow-up questions.",
      inputSchema: {
        focusSymbols: dailyBriefingInputSchema.shape.focusSymbols,
        portfolioContext: dailyBriefingInputSchema.shape.portfolioContext,
        positions: dailyBriefingInputSchema.shape.positions,
      },
    },
    async (input) => {
      try {
        const parsed = dailyBriefingInputSchema.parse(input);
        return jsonResult(await getDailyBriefing(parsed));
      } catch (error) {
        return errorResult(`get_daily_briefing failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_trade_setup",
    {
      description:
        "Aggressive short-term trade setup for one symbol: entry zone, stop loss, profit targets, risk/reward, catalysts, and suggested action. Research/trading framework only — not financial advice.",
      inputSchema: {
        symbol: tradeSetupInputSchema.shape.symbol,
        accountContext: tradeSetupInputSchema.shape.accountContext,
      },
    },
    async (input) => {
      try {
        const parsed = tradeSetupInputSchema.parse(input);
        return jsonResult(await getTradeSetup(parsed));
      } catch (error) {
        return errorResult(`get_trade_setup failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_portfolio_trade_plan",
    {
      description:
        "Portfolio-aware trading plan using accountContext from ChatGPT Robinhood connector (positions, buying power). Read-only research — does not place trades or fetch broker data.",
      inputSchema: {
        accountContext: portfolioTradePlanInputSchema.shape.accountContext,
        timeframe: portfolioTradePlanInputSchema.shape.timeframe,
      },
    },
    async (input) => {
      try {
        const parsed = portfolioTradePlanInputSchema.parse(input);
        return jsonResult(await getPortfolioTradePlan(parsed));
      } catch (error) {
        return errorResult(`get_portfolio_trade_plan failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_aggressive_watchlist_rankings",
    {
      description:
        "Rank a watchlist by near-term aggressive profit opportunity with entry triggers, stops, targets, and setup types. Research framework only.",
      inputSchema: {
        symbols: aggressiveWatchlistRankingsInputSchema.shape.symbols,
        timeframe: aggressiveWatchlistRankingsInputSchema.shape.timeframe,
      },
    },
    async (input) => {
      try {
        const parsed = aggressiveWatchlistRankingsInputSchema.parse(input);
        return jsonResult(await getAggressiveWatchlistRankings(parsed));
      } catch (error) {
        return errorResult(
          `get_aggressive_watchlist_rankings failed: ${String(error)}`,
        );
      }
    },
  );

  server.registerTool(
    "get_intraday_decision_check",
    {
      description:
        "After market open: should I act now? Pass accountContext from ChatGPT Robinhood connector for position-aware decisions. Read-only research.",
      inputSchema: {
        symbols: intradayDecisionCheckInputSchema.shape.symbols,
        accountContext: intradayDecisionCheckInputSchema.shape.accountContext,
      },
    },
    async (input) => {
      try {
        const parsed = intradayDecisionCheckInputSchema.parse(input);
        return jsonResult(await getIntradayDecisionCheck(parsed));
      } catch (error) {
        return errorResult(`get_intraday_decision_check failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_best_trades_today",
    {
      description:
        "Find highest-conviction short-term trade candidates right now with transparent sub-scores, entry/stop/targets, and optional portfolio rotation plan. Pass accountContext from ChatGPT Robinhood connector. Research framework only — not financial advice.",
      inputSchema: {
        symbols: bestTradesTodayInputSchema.shape.symbols,
        maxResults: bestTradesTodayInputSchema.shape.maxResults,
        timeframe: bestTradesTodayInputSchema.shape.timeframe,
        riskTolerance: bestTradesTodayInputSchema.shape.riskTolerance,
        accountContext: bestTradesTodayInputSchema.shape.accountContext,
      },
    },
    async (input) => {
      try {
        const parsed = bestTradesTodayInputSchema.parse(input);
        return jsonResult(await getBestTradesToday(parsed));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return jsonResult({
          error: message,
          failingStage: "get_best_trades_today",
          elapsedMs: null,
          partial: false,
          cached: false,
          cachedAt: null,
          warnings: [`get_best_trades_today failed: ${message}`],
          results: [],
        });
      }
    },
  );

  server.registerTool(
    "get_historical_prices",
    {
      description:
        "Fetch OHLCV price history for one or more symbols with 20/50-day SMA distance and 52-week high/low via yfinance (free, 15-min delay). Read-only.",
      inputSchema: {
        symbols: historicalPricesInputSchema.shape.symbols,
        period: historicalPricesInputSchema.shape.period,
        interval: historicalPricesInputSchema.shape.interval,
      },
    },
    async (input) => {
      try {
        const parsed = historicalPricesInputSchema.parse(input);
        return jsonResult(
          await getHistoricalPrices(parsed.symbols, parsed.period, parsed.interval),
        );
      } catch (error) {
        return errorResult(`get_historical_prices failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_technical_indicators",
    {
      description:
        "Return RSI (14), MACD (12/26/9), Bollinger Bands (20), and volume vs 20-day average with interpretation hints. Read-only.",
      inputSchema: {
        symbol: technicalIndicatorsInputSchema.shape.symbol,
        interval: technicalIndicatorsInputSchema.shape.interval,
      },
    },
    async (input) => {
      try {
        const parsed = technicalIndicatorsInputSchema.parse(input);
        return jsonResult(await getTechnicalIndicators(parsed.symbol, parsed.interval));
      } catch (error) {
        return errorResult(`get_technical_indicators failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_sector_rotation",
    {
      description:
        "Return today's performance for all 11 S&P 500 sector ETFs (XLK, XLF, XLV, XLE, XLI, XLY, XLP, XLU, XLRE, XLB, XLC) sorted by change %. rotationTheme is Defensive, Risk-on, or Mixed from the defensive-minus-growth/cyclical spread, with time-adjusted volume. Read-only.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(await getSectorRotation());
      } catch (error) {
        return errorResult(`get_sector_rotation failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_ticker_news",
    {
      description:
        "Fetch and summarize recent news for a ticker with per-article sentiment and overall sentiment score (-1 to +1). Finnhub when configured, Yahoo Finance fallback. Read-only.",
      inputSchema: {
        symbol: tickerNewsInputSchema.shape.symbol,
        limit: tickerNewsInputSchema.shape.limit,
      },
    },
    async (input) => {
      try {
        const parsed = tickerNewsInputSchema.parse(input);
        return jsonResult(await getTickerNews(parsed.symbol, parsed.limit));
      } catch (error) {
        return errorResult(`get_ticker_news failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_options_flow",
    {
      description:
        "Return unusual options activity for a symbol or market-wide. Uses Unusual Whales when UNUSUAL_WHALES_API_TOKEN is set; otherwise yfinance (Yahoo options chain) fallback for single-symbol lookups. Read-only.",
      inputSchema: {
        symbol: optionsFlowInputSchema.shape.symbol,
        minPremium: optionsFlowInputSchema.shape.minPremium,
      },
    },
    async (input) => {
      try {
        const parsed = optionsFlowInputSchema.parse(input);
        return jsonResult(
          await getOptionsFlow(parsed.symbol, parsed.minPremium),
        );
      } catch (error) {
        return errorResult(`get_options_flow failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_intraday_prices",
    {
      description:
        "Fetch intraday OHLCV bars at 1m, 5m, or 15m with volume spike, trend, and reversal detection via yfinance (15-min delay). Read-only.",
      inputSchema: {
        symbols: intradayPricesInputSchema.shape.symbols,
        interval: intradayPricesInputSchema.shape.interval,
        lookback_bars: intradayPricesInputSchema.shape.lookback_bars,
      },
    },
    async (input) => {
      try {
        const parsed = intradayPricesInputSchema.parse(input);
        return jsonResult(
          await getIntradayPrices(
            parsed.symbols,
            parsed.interval,
            parsed.lookback_bars,
          ),
        );
      } catch (error) {
        return errorResult(`get_intraday_prices failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "monitor_price_alerts",
    {
      description:
        "Check symbols against price alert conditions (above/below, percent change, volume spike) using yfinance intraday data. Read-only monitoring — does not send notifications.",
      inputSchema: {
        alerts: monitorPriceAlertsInputSchema.shape.alerts,
        interval: monitorPriceAlertsInputSchema.shape.interval,
      },
    },
    async (input) => {
      try {
        const parsed = monitorPriceAlertsInputSchema.parse(input);
        return jsonResult(
          await monitorPriceAlerts(parsed.alerts, parsed.interval),
        );
      } catch (error) {
        return errorResult(`monitor_price_alerts failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_social_sentiment",
    {
      description:
        "Aggregate social sentiment. StockTwits is cleaned, deduped, and paginated across the lookback. One post per author counts toward the percentages. Reddit and Twitter run only when configured; otherwise they are listed in sourcesSkipped. Read-only.",
      inputSchema: {
        symbols: socialSentimentInputSchema.shape.symbols,
        lookback_hours: socialSentimentInputSchema.shape.lookback_hours,
        sources: socialSentimentInputSchema.shape.sources,
      },
    },
    async (input) => {
      try {
        const parsed = socialSentimentInputSchema.parse(input);
        return jsonResult(
          await getSocialSentiment(
            parsed.symbols,
            parsed.lookback_hours,
            parsed.sources ?? ["reddit", "stocktwits", "twitter"],
          ),
        );
      } catch (error) {
        return errorResult(`get_social_sentiment failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "analyze_options_chain",
    {
      description:
        "Analyze an options chain and return ranked trade candidates with delta, breakeven, theta, POP, and risk/reward score via yfinance. Read-only research — not financial advice.",
      inputSchema: {
        symbol: analyzeOptionsChainInputSchema.shape.symbol,
        option_type: analyzeOptionsChainInputSchema.shape.option_type,
        min_expiry_days: analyzeOptionsChainInputSchema.shape.min_expiry_days,
        max_expiry_days: analyzeOptionsChainInputSchema.shape.max_expiry_days,
        min_delta: analyzeOptionsChainInputSchema.shape.min_delta,
        max_delta: analyzeOptionsChainInputSchema.shape.max_delta,
      },
    },
    async (input) => {
      try {
        const parsed = analyzeOptionsChainInputSchema.parse(input);
        return jsonResult(
          await analyzeOptionsChain(
            parsed.symbol,
            parsed.option_type,
            parsed.min_expiry_days,
            parsed.max_expiry_days,
            parsed.min_delta,
            parsed.max_delta,
          ),
        );
      } catch (error) {
        return errorResult(`analyze_options_chain failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "get_iv_rank",
    {
      description:
        "Compare validated at-the-money implied volatility with 30-day historical volatility. Returns current IV when option quotes are reliable, the IV-to-HV ratio, and where current HV sits in its own history (historical volatility, not an IV rank). Read-only.",
      inputSchema: {
        symbols: ivRankInputSchema.shape.symbols,
        lookback_days: ivRankInputSchema.shape.lookback_days,
      },
    },
    async (input) => {
      try {
        const parsed = ivRankInputSchema.parse(input);
        return jsonResult(await getIvRank(parsed.symbols, parsed.lookback_days));
      } catch (error) {
        return errorResult(`get_iv_rank failed: ${String(error)}`);
      }
    },
  );

  server.registerTool(
    "simulate_options_pnl",
    {
      description:
        "Simulate options P&L across stock price and date scenarios using Black-Scholes. Payoff matrix before placing a trade. Read-only — not financial advice.",
      inputSchema: {
        symbol: simulateOptionsPnlInputSchema.shape.symbol,
        option_type: simulateOptionsPnlInputSchema.shape.option_type,
        strike: simulateOptionsPnlInputSchema.shape.strike,
        expiration: simulateOptionsPnlInputSchema.shape.expiration,
        premium_paid: simulateOptionsPnlInputSchema.shape.premium_paid,
        contracts: simulateOptionsPnlInputSchema.shape.contracts,
        price_scenarios: simulateOptionsPnlInputSchema.shape.price_scenarios,
        date_scenarios: simulateOptionsPnlInputSchema.shape.date_scenarios,
      },
    },
    async (input) => {
      try {
        const parsed = simulateOptionsPnlInputSchema.parse(input);
        return jsonResult(
          await simulateOptionsPnl(
            parsed.symbol,
            parsed.option_type,
            parsed.strike,
            parsed.expiration,
            parsed.premium_paid,
            parsed.contracts,
            parsed.price_scenarios,
            parsed.date_scenarios,
          ),
        );
      } catch (error) {
        return errorResult(`simulate_options_pnl failed: ${String(error)}`);
      }
    },
  );
}
