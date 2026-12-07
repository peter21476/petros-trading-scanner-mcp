import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { YahooQuote } from "../types/market.js";
import {
  clearPremarketQuoteCache,
  getPremarketQuotes,
  infoToPremarketQuote,
  nasdaqAssetClass,
  nasdaqRetryAllowed,
  orderPremarketLookups,
} from "./premarketQuotes.js";

function quote(symbol: string): YahooQuote {
  return {
    symbol,
    price: 10,
    preMarketPrice: 10,
    preMarketChangePercent: 1,
  } as YahooQuote;
}

describe("getPremarketQuotes", () => {
  it("requests SPY and QQQ as ETFs and starts slow symbols first", () => {
    assert.equal(nasdaqAssetClass("SPY"), "etf");
    assert.equal(nasdaqAssetClass("QQQ"), "etf");
    assert.equal(nasdaqAssetClass("AAPL"), "stocks");
    assert.deepEqual(orderPremarketLookups(["ZZZ", "AAPL", "QQQ"]), ["AAPL", "QQQ", "ZZZ"]);
    assert.equal(nasdaqRetryAllowed(Date.now() + 2_000), true);
    assert.equal(nasdaqRetryAllowed(Date.now() + 100), false);
  });

  it("serves a second read from the 20 second cache", async () => {
    clearPremarketQuoteCache();
    let calls = 0;
    const fetchQuote = async (symbol: string): Promise<YahooQuote | null> => {
      calls += 1;
      return quote(symbol);
    };
    const limits = { deadlineMs: 400, timeoutMs: 200, concurrency: 4 };
    const first = await getPremarketQuotes(["AVGO", "NVDA"], fetchQuote, limits);
    const second = await getPremarketQuotes(["AVGO", "NVDA"], fetchQuote, limits);

    assert.equal(first.cacheHits, 0);
    assert.equal(first.cacheMisses, 2);
    assert.equal(first.quotes.size, 2);
    assert.equal(first.timeouts, 0);
    assert.ok(first.p50Ms != null && first.maxMs != null);
    assert.equal(second.cacheHits, 2);
    assert.equal(second.cacheMisses, 0);
    assert.equal(calls, 2);
  });

  it("returns before the deadline when symbols do not answer", async () => {
    clearPremarketQuoteCache();
    const fetchQuote = (symbol: string, timeoutMs: number) =>
      new Promise<YahooQuote | null>((resolve) => {
        setTimeout(() => resolve(quote(symbol)), Math.max(timeoutMs - 15, 0));
      });
    const started = Date.now();
    const batch = await getPremarketQuotes(
      ["A", "B", "C", "D", "E", "F"],
      fetchQuote,
      { deadlineMs: 90, timeoutMs: 70, concurrency: 2 },
    );

    assert.ok(Date.now() - started < 250);
    assert.ok(batch.quotes.size >= 1 && batch.quotes.size < 6);
    assert.equal(batch.quotes.size + batch.missing.length, 6);
    assert.ok(batch.timeouts >= 1);
    assert.equal(batch.cacheMisses, 6);
  });

  it("does not cache a failed lookup", async () => {
    clearPremarketQuoteCache();
    let calls = 0;
    const fetchQuote = async (): Promise<YahooQuote | null> => {
      calls += 1;
      return null;
    };
    const limits = { deadlineMs: 400, timeoutMs: 200, concurrency: 1 };
    await getPremarketQuotes(["AVGO"], fetchQuote, limits);
    await getPremarketQuotes(["AVGO"], fetchQuote, limits);
    assert.equal(calls, 2);
  });

  it("keeps a premarket info print and drops a regular-session print", () => {
    const premarket = infoToPremarketQuote("AVGO", {
      data: {
        symbol: "AVGO",
        companyName: "Broadcom",
        marketStatus: "Pre Market",
        primaryData: {
          lastSalePrice: "$337.45",
          netChange: "-2.86",
          percentageChange: "-0.84%",
          volume: "123,456",
          lastTradeTimestamp: "Dec 3, 2026 8:14 AM ET",
        },
        secondaryData: { lastSalePrice: "$340.31", percentageChange: "1.10%" },
      },
    });
    assert.equal(premarket?.preMarketPrice, 337.45);
    assert.equal(premarket?.preMarketChangePercent, -0.84);
    assert.equal(
      infoToPremarketQuote("AVGO", {
        data: {
          marketStatus: "Open",
          primaryData: { lastSalePrice: "$340", percentageChange: "1%" },
        },
      }),
      null,
    );

    const globalSession = infoToPremarketQuote("NVDA", {
      data: {
        symbol: "NVDA",
        companyName: "NVIDIA Corporation",
        marketStatus: "Global Trading Session",
        primaryData: {
          lastSalePrice: "$130.94",
          netChange: "-7.87",
          percentageChange: "-5.67%",
          lastTradeTimestamp: "Dec 7, 2026 8:14 AM ET",
        },
        secondaryData: {
          lastSalePrice: "$138.63",
          percentageChange: "-7.93%",
          lastTradeTimestamp: "Closed at Dec 4, 2026 4:00 PM ET",
        },
      },
    });
    assert.equal(globalSession?.preMarketPrice, 130.94);
    assert.equal(globalSession?.preMarketChangePercent, -5.67);
    assert.equal(globalSession?.previousClose, 138.63);
  });
});
