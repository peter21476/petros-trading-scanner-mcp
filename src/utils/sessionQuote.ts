import type { YahooQuote } from "../types/market.js";
import { detectMarketSession, type MarketSession } from "./marketSession.js";

export type QuoteSession = "premarket" | "regular" | "afterhours" | "closed";

export interface SessionQuote {
  symbol: string;
  session: QuoteSession;
  price: number | null;
  priceAsOf: string | null;
  previousClose: number | null;
  changePercent: number | null;
  sessionChangePercent: number | null;
  premarketChangePercent: number | null;
  usingPriorSession: boolean;
  source: string | null;
}

export const PRIOR_SESSION_SUMMARY =
  "Based on prior-session close (premarket data unavailable)";

export const PRIOR_SESSION_CONFIDENCE_WARNING =
  "Inputs are from the prior session while the market is open. Confidence capped at 50.";

export function quoteSession(session: MarketSession): QuoteSession {
  if (session === "premarket") return "premarket";
  if (session === "regular") return "regular";
  if (session === "after_hours") return "afterhours";
  return "closed";
}

function hasPremarketPrint(quote: YahooQuote): boolean {
  return quote.preMarketPrice != null && quote.preMarketPrice > 0;
}

export function resolveSessionQuote(
  quote: YahooQuote | null | undefined,
  now = new Date(),
): SessionQuote {
  const session = quoteSession(detectMarketSession(now));
  if (!quote) {
    return {
      symbol: "",
      session,
      price: null,
      priceAsOf: null,
      previousClose: null,
      changePercent: null,
      sessionChangePercent: null,
      premarketChangePercent: null,
      usingPriorSession: session === "premarket" || session === "regular" || session === "afterhours",
      source: null,
    };
  }

  const sessionChangePercent = quote.sessionChangePercent ?? null;
  const premarketChangePercent = hasPremarketPrint(quote)
    ? (quote.preMarketChangePercent ?? null)
    : null;
  const priceAsOf =
    quote.providerTimestamps?.nasdaq?.iso ??
    quote.providerTimestamps?.yahoo?.iso ??
    quote.asOf ??
    null;

  let price = quote.price;
  let changePercent = quote.changePercent;
  let usingPriorSession = false;

  if (session === "premarket") {
    if (hasPremarketPrint(quote)) {
      price = quote.preMarketPrice;
      changePercent = premarketChangePercent ?? quote.changePercent;
    } else {
      usingPriorSession = true;
      changePercent = sessionChangePercent ?? quote.changePercent;
    }
  } else if (
    (session === "regular" || session === "afterhours") &&
    (quote.dataFreshness === "closed_session" || quote.dataFreshness === "stale")
  ) {
    usingPriorSession = true;
    changePercent = sessionChangePercent ?? quote.changePercent;
  }

  return {
    symbol: quote.symbol,
    session,
    price,
    priceAsOf,
    previousClose: quote.previousClose ?? null,
    changePercent,
    sessionChangePercent,
    premarketChangePercent,
    usingPriorSession,
    source: quote.source ?? null,
  };
}

export function capConfidenceForStaleSession(
  confidence: number,
  usingPriorSession: boolean,
  now = new Date(),
): number {
  if (!usingPriorSession) {
    return confidence;
  }
  const session = quoteSession(detectMarketSession(now));
  if (session === "premarket" || session === "regular") {
    return Math.min(Math.round(confidence), 50);
  }
  return confidence;
}

export function prefixPriorSession(text: string, usingPriorSession: boolean): string {
  if (!usingPriorSession) {
    return text;
  }
  if (text.includes(PRIOR_SESSION_SUMMARY)) {
    return text;
  }
  return `${PRIOR_SESSION_SUMMARY}. ${text}`;
}
