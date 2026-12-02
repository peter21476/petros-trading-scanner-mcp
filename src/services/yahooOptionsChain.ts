import { withYahooThrottle } from "./yahooSpark.js";
import {
  isYahooRateLimited,
  markYahooRateLimited,
} from "../utils/yahooRateLimit.js";
import { logger } from "../utils/logger.js";
import {
  clearYahooAuthCache,
  getYahooAuth,
  yahooAuthenticatedGet,
} from "./yahooCrumb.js";

export interface YahooOptionContract {
  strike?: number;
  openInterest?: number;
  volume?: number;
  ask?: number;
  bid?: number;
  lastPrice?: number;
  impliedVolatility?: number;
  inTheMoney?: boolean;
  contractSymbol?: string;
}

export interface YahooOptionsBlock {
  expirationDate?: number;
  calls?: YahooOptionContract[];
  puts?: YahooOptionContract[];
}

export interface YahooOptionsQuote {
  /** yfinance fast_info["last_price"]. Not regularMarketPreviousClose. */
  regularMarketPrice?: number;
  regularMarketPreviousClose?: number;
  preMarketPrice?: number;
  postMarketPrice?: number;
}

export interface YahooOptionsResult {
  expirationDates?: number[];
  quote?: YahooOptionsQuote;
  options?: YahooOptionsBlock[];
}

/**
 * Live underlying price. Equivalent to yfinance `ticker.fast_info["last_price"]`,
 * which is Yahoo `regularMarketPrice` — not the previous close and not the
 * last daily bar, which can still be the prior session.
 */
export function yahooLastPrice(
  result: YahooOptionsResult | null | undefined,
): number | null {
  const price = result?.quote?.regularMarketPrice;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  return price;
}

interface YahooOptionsResponse {
  optionChain?: {
    result?: YahooOptionsResult[];
    error?: { description?: string };
  };
}

const YAHOO_OPTIONS_HOSTS = [
  "query2.finance.yahoo.com",
  "query1.finance.yahoo.com",
] as const;

export function formatExpirationDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

export function daysToExpiration(expirationIso: string): number {
  const exp = new Date(`${expirationIso}T00:00:00Z`);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return Math.round((exp.getTime() - today.getTime()) / 86_400_000);
}

async function fetchOptionsChainOnce(
  symbol: string,
  host: (typeof YAHOO_OPTIONS_HOSTS)[number],
  expirationTs?: number,
): Promise<YahooOptionsResult | null> {
  const auth = await getYahooAuth();
  if (!auth) {
    return null;
  }

  const dateParam = expirationTs != null ? `&date=${expirationTs}` : "";
  const url = `https://${host}/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(auth.crumb)}${dateParam}`;

  const response = await withYahooThrottle(() =>
    yahooAuthenticatedGet(url, symbol),
  );

  if (!response) {
    return null;
  }

  if (response.status === 429) {
    markYahooRateLimited();
    return null;
  }

  if (response.status === 401) {
    clearYahooAuthCache();
    return null;
  }

  if (!response.ok) {
    return null;
  }

  const data = (await response.json()) as YahooOptionsResponse;
  if (data.optionChain?.error?.description) {
    logger.warn("Yahoo options chain error", {
      symbol,
      error: data.optionChain.error.description,
    });
  }

  return data.optionChain?.result?.[0] ?? null;
}

/**
 * Fetch Yahoo Finance options chain (yfinance data source).
 */
export async function fetchYahooOptionsChain(
  symbol: string,
  expirationTs?: number,
): Promise<YahooOptionsResult | null> {
  if (isYahooRateLimited()) {
    return null;
  }

  for (const host of YAHOO_OPTIONS_HOSTS) {
    const result = await fetchOptionsChainOnce(symbol, host, expirationTs);
    if (result) {
      return result;
    }
  }

  return null;
}

/**
 * Load option chains for expirations within [minDays, maxDays].
 */
export async function fetchOptionsChainsInRange(
  symbol: string,
  minDays: number,
  maxDays: number,
): Promise<{
  underlyingPrice: number | null;
  expirations: Array<{
    expiration: string;
    daysToExpiration: number;
    calls: YahooOptionContract[];
    puts: YahooOptionContract[];
  }>;
  warnings: string[];
}> {
  const upper = symbol.toUpperCase();
  const warnings: string[] = [];
  const base = await fetchYahooOptionsChain(upper);
  if (!base?.expirationDates?.length) {
    warnings.push(`No options expirations for ${upper}`);
    return { underlyingPrice: null, expirations: [], warnings };
  }

  const underlyingPrice = base.quote?.regularMarketPrice ?? null;
  const expirations: Array<{
    expiration: string;
    daysToExpiration: number;
    calls: YahooOptionContract[];
    puts: YahooOptionContract[];
  }> = [];

  for (const expirationTs of base.expirationDates) {
    const expiration = formatExpirationDate(expirationTs);
    const dte = daysToExpiration(expiration);
    if (dte < minDays || dte > maxDays) {
      continue;
    }

    const chain =
      base.expirationDates[0] === expirationTs && base.options?.[0]
        ? base
        : await fetchYahooOptionsChain(upper, expirationTs);
    const block = chain?.options?.[0];
    if (!block) {
      warnings.push(`Missing chain for ${upper} ${expiration}`);
      continue;
    }

    expirations.push({
      expiration,
      daysToExpiration: dte,
      calls: block.calls ?? [],
      puts: block.puts ?? [],
    });
  }

  return { underlyingPrice, expirations, warnings };
}
