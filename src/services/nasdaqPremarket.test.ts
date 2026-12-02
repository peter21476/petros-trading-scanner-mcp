import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FetchError } from "./http.js";
import {
  collectPremarketOverlay,
  nasdaqWatchlistSymbol,
  planPremarketOverlayRequests,
  preferOverlayQuotes,
  shouldRetryOverlay,
  watchlistRowToQuote,
} from "./nasdaqPremarket.js";

const SYMBOLS = [
  "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL", "AVGO", "AMD", "TSM", "MU",
  "INTC", "AMAT", "LRCX", "MRVL", "SMCI", "TSLA", "WDC", "GTLB", "MDB", "HPE",
  "ENB", "BMO", "SIG", "M", "SPCX", "BRK-B", "QQQ", "SPY", "SOXL", "TQQQ",
];

describe("premarket overlay requests", () => {
  it("keeps each Nasdaq call at 20 symbols and runs stocks and etfs as separate calls", () => {
    const chunks = planPremarketOverlayRequests(SYMBOLS);
    assert.equal(chunks.length, 4);
    assert.ok(chunks.every((chunk) => chunk.length <= 20));
    assert.equal(chunks[0]?.length, 20);
    assert.equal(chunks[1]?.length, 10);
    assert.equal(chunks[0]?.every((item) => item.assetClass === "stocks"), true);
    assert.equal(chunks[2]?.every((item) => item.assetClass === "etf"), true);
    assert.equal(nasdaqWatchlistSymbol("BRK-B"), "BRK.B");
  });

  it("reads a premarket watchlist row and maps BRK.B back to BRK-B", () => {
    const quote = watchlistRowToQuote(
      {
        symbol: "BRK.B",
        companyName: "Berkshire",
        lastSalePrice: "$569.03",
        netChange: "-4.70",
        percentageChange: "-0.82%",
        lastTradeTimestamp: "Dec 2, 2026 9:28 AM ET",
        volume: "12,345",
        marketStatus: "Pre Market",
      },
      new Map([["BRK.B", "BRK-B"]]),
    );
    assert.ok(quote);
    assert.equal(quote?.symbol, "BRK-B");
    assert.equal(quote?.preMarketPrice, 569.03);
    assert.equal(quote?.preMarketChangePercent, -0.82);
    assert.equal(quote?.sessionChangePercent, null);
    assert.equal(
      watchlistRowToQuote(
        { symbol: "AAPL", lastSalePrice: "$1", percentageChange: "1%", marketStatus: "Closed" },
        new Map(),
      ),
      null,
    );
  });

  it("prefers the stock print over the etf print for the same symbol", () => {
    const stock = watchlistRowToQuote(
      {
        symbol: "AAPL",
        lastSalePrice: "$10",
        percentageChange: "1%",
        marketStatus: "Pre Market",
      },
      new Map(),
    );
    const etf = watchlistRowToQuote(
      {
        symbol: "AAPL",
        lastSalePrice: "$11",
        percentageChange: "2%",
        marketStatus: "Pre Market",
      },
      new Map(),
    );
    assert.ok(stock && etf);
    const chosen = preferOverlayQuotes([
      { quote: etf, assetClass: "etf" },
      { quote: stock, assetClass: "stocks" },
    ]);
    assert.equal(chosen.get("AAPL")?.preMarketPrice, 10);
  });

  it("retries a chunk once on timeout and leaves a failed symbol out", async () => {
    const attempts = new Map<string, number>();
    const result = await collectPremarketOverlay(["AAPL", "QQQ"], () => 3_000, async (chunk) => {
      const key = chunk[0]?.assetClass ?? "stocks";
      const count = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, count);
      if (key === "etf") {
        throw new FetchError("timeout after 3000ms");
      }
      if (count === 1) {
        throw new FetchError("HTTP 503", 503);
      }
      const quote = watchlistRowToQuote(
        {
          symbol: "AAPL",
          lastSalePrice: "$100",
          percentageChange: "1%",
          marketStatus: "Pre Market",
        },
        new Map(),
      );
      assert.ok(quote);
      return [quote];
    });

    assert.equal(attempts.get("stocks"), 2);
    assert.equal(attempts.get("etf"), 2);
    assert.equal(result.retried, 2);
    assert.equal(result.failedRequests, 1);
    assert.equal(result.quotes.get("AAPL")?.preMarketPrice, 100);
    assert.equal(result.quotes.has("QQQ"), false);
  });

  it("does not retry a 4xx", async () => {
    let calls = 0;
    const result = await collectPremarketOverlay(["AAPL"], () => 3_000, async () => {
      calls += 1;
      throw new FetchError("HTTP 404", 404);
    });
    assert.equal(calls, 2);
    assert.equal(result.quotes.size, 0);
    assert.equal(result.retried, 0);
    assert.equal(shouldRetryOverlay(new FetchError("timeout after 3000ms")), true);
    assert.equal(shouldRetryOverlay(new FetchError("HTTP 503", 503)), true);
    assert.equal(shouldRetryOverlay(new FetchError("HTTP 404", 404)), false);
  });
});
