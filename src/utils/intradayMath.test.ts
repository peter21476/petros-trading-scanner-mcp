import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildIntradaySummary,
  detectReversal,
  quoteSnapshotFromBars,
} from "../utils/intradayMath.js";
import type { IntradayBar } from "../types/marketResearch.js";

function makeBars(closes: number[]): IntradayBar[] {
  return closes.map((close, index) => ({
    timestamp: `2026-06-26T14:${String(index).padStart(2, "0")}:00.000Z`,
    open: close - 0.2,
    high: close + 0.5,
    low: close - 0.5,
    close,
    volume: 100_000 + index * 10_000,
  }));
}

describe("intradayMath", () => {
  it("detects bullish reversal in last 6 bars", () => {
    const bars = makeBars([100, 99, 98, 97, 98.5, 100]);
    assert.equal(detectReversal(bars), "bullish_reversal");
  });

  it("detects bearish reversal in last 6 bars", () => {
    const bars = makeBars([100, 101, 102, 103, 101.5, 100]);
    assert.equal(detectReversal(bars), "bearish_reversal");
  });

  it("returns null when fewer than 6 bars", () => {
    assert.equal(detectReversal(makeBars([100, 101, 102])), null);
  });

  it("builds intraday summary with trend and volume spike", () => {
    const bars = makeBars([100, 101, 102, 103, 104, 105]);
    const summary = buildIntradaySummary(bars);
    assert.equal(summary.trend, "up");
    assert.equal(summary.currentPrice, 105);
    assert.ok(summary.volumeSpike != null);
    assert.ok(summary.intradayChangePercent != null);
  });

  it("builds quote snapshot from bars", () => {
    const bars = makeBars([100, 101, 102]);
    const quote = quoteSnapshotFromBars(bars);
    assert.ok(quote);
    assert.equal(quote.currentPrice, 102);
    assert.equal(quote.openPrice, 99.8);
  });
});
