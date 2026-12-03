import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { YahooQuote } from "../types/market.js";
import {
  clearPremarketQuoteCache,
  getPremarketQuotes,
  infoToPremarketQuote,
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

    assert.ok(Date.now() - started < 200);
    assert.equal(batch.quotes.size, 2);
    assert.equal(batch.missing.length, 4);
    assert.equal(batch.cacheMisses, 6);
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
  });
});
