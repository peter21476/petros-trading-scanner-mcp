import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { YahooQuote } from "../types/market.js";
import { detectMarketSession } from "./marketSession.js";
import { formatEarningsRisk } from "../services/marketData.js";
import { neutralSemiconductorStrength, reviewPosition, scoreWatchlistSymbol } from "../services/scoring.js";
import { alignFreshnessWithUsedPrice } from "./dataFreshness.js";
import {
  capConfidenceForStaleSession,
  prefixPriorSession,
  PRIOR_SESSION_SUMMARY,
  quoteSession,
  resolveSessionQuote,
} from "./sessionQuote.js";

const PREMARKET = new Date("2026-12-02T12:55:00Z");
const CLOSED = new Date("2026-12-05T15:00:00Z");

function quote(overrides: Partial<YahooQuote> = {}): YahooQuote {
  return {
    symbol: "NVDA",
    price: 156.67,
    change: 4.12,
    changePercent: 2.7,
    previousClose: 152.55,
    preMarketPrice: null,
    preMarketChangePercent: null,
    sessionChangePercent: 2.7,
    volume: 1_000_000,
    shortName: "NVIDIA",
    source: "Finnhub",
    ...overrides,
  };
}

describe("resolveSessionQuote", () => {
  it("uses the Nasdaq premarket print instead of the prior close", () => {
    const view = resolveSessionQuote(
      quote({
        preMarketPrice: 154.11,
        preMarketChangePercent: -1.48,
        price: 154.11,
        changePercent: -1.48,
        source: "Nasdaq",
        asOf: "2026-12-02T12:59:00.000Z",
      }),
      PREMARKET,
    );

    assert.equal(view.session, "premarket");
    assert.equal(view.usingPriorSession, false);
    assert.equal(view.price, 154.11);
    assert.equal(view.changePercent, -1.48);
    assert.equal(view.premarketChangePercent, -1.48);
    assert.equal(view.sessionChangePercent, 2.7);
  });

  it("labels a Finnhub close as the prior session during premarket", () => {
    const view = resolveSessionQuote(
      quote({ preMarketChangePercent: 2.7 }),
      PREMARKET,
    );

    assert.equal(view.usingPriorSession, true);
    assert.equal(view.changePercent, 2.7);
    assert.equal(view.premarketChangePercent, null);
    assert.equal(view.price, 156.67);
    assert.equal(capConfidenceForStaleSession(82, true, PREMARKET), 50);
    assert.equal(
      prefixPriorSession("Semiconductors outperforming market.", true),
      `${PRIOR_SESSION_SUMMARY}. Semiconductors outperforming market.`,
    );
  });

  it("caps position-review confidence when sector data is the prior session", () => {
    const review = reviewPosition({
      symbol: "NVDA",
      signal: {
        symbol: "NVDA",
        score: 8,
        bias: "bullish",
        reasons: ["Semiconductor sector strength is strong"],
        riskFlags: [],
        usingPriorSession: false,
        confidence: 90,
      },
      marketBias: { bias: "neutral", score: 5, confidence: 32, reasons: [] },
      semiconductorStrength: {
        ...neutralSemiconductorStrength(),
        strength: "strong",
        sectorScore: 8.2,
        bias: "bullish",
        confidence: 92,
        positiveCount: 11,
        totalChecked: 11,
        usingPriorSession: true,
        sessionLabel: "prior-session close",
      },
    });

    assert.match(review.thesis, /Based on prior-session close/);
    assert.deepEqual(review.marketBias.reasons, ["no market-bias reasons available"]);
    assert.ok(review.confidence <= 50);
    const phase = quoteSession(detectMarketSession());
    if (phase === "premarket" || phase === "regular") {
      assert.ok(review.confidence <= 50);
      assert.ok(review.warnings?.some((warning) => warning.includes("capped at 50")));
    }
  });

  it("keeps a premarket print from being labeled as the prior close", () => {
    const raw = quote({
      preMarketPrice: 337.45,
      preMarketChangePercent: -0.84,
      price: 337.45,
      changePercent: -0.84,
      sessionChangePercent: 5.41,
      asOf: "2026-12-01T21:00:00.000Z",
      dataFreshness: "closed_session",
      freshnessAgeMinutes: 1023,
      freshnessReason: "Premarket active; quote reflects prior regular-session close",
      providerTimestamps: {
        nasdaq: {
          iso: "2026-12-02T13:14:00.000Z",
          rawField: "lastTradeTimestamp",
          rawValue: "Dec 2, 2026 8:14 AM ET",
        },
      },
    });
    const aligned = alignFreshnessWithUsedPrice(raw, new Date("2026-12-02T14:02:00Z"));
    assert.equal(aligned.dataFreshness, "premarket_live");
    assert.equal(aligned.freshnessAgeMinutes, 48);
    assert.match(aligned.freshnessReason ?? "", /Premarket trade at Dec 2, 2026 8:14 AM ET/);

    if (quoteSession(detectMarketSession()) === "premarket") {
      const signal = scoreWatchlistSymbol({
        symbol: "AVGO",
        quote: raw,
        finvizLists: [],
        marketBias: { bias: "neutral", score: 5, confidence: 32, reasons: [] },
        semiconductorStrength: neutralSemiconductorStrength(),
      });
      assert.equal(signal.usingPriorSession, false);
      assert.equal(signal.dataFreshness, "premarket_live");
      assert.doesNotMatch(signal.freshnessReason ?? "", /prior regular-session close/);
    }
  });

  it("does not exit or add a position from a small premarket move", () => {
    const review = reviewPosition({
      symbol: "AVGO",
      now: PREMARKET,
      signal: {
        symbol: "AVGO",
        score: 3,
        bias: "bearish",
        reasons: ["Price change -0.84%"],
        riskFlags: [],
        changePercent: -0.84,
        sessionChangePercent: 5.41,
        premarketChangePercent: -0.84,
        usingPriorSession: false,
        confidence: 80,
        dataFreshness: "premarket_live",
      },
      marketBias: { bias: "bearish", score: 4, confidence: 32, reasons: [] },
      semiconductorStrength: {
        ...neutralSemiconductorStrength(),
        strength: "weak",
        sectorScore: 3,
        bias: "bearish",
        confidence: 70,
      },
      earningsRisk: formatEarningsRisk({
        date: "2026-12-09",
        time: "after_close",
        symbol: "AVGO",
        company: "Broadcom",
      }),
    });

    assert.equal(review.action, "watch");
    assert.notEqual(review.action, "exit");
    assert.notEqual(review.action, "add");
    assert.match(review.thesis, /Premarket-only review/);
    assert.ok(review.warnings?.includes("Premarket confidence capped at 50"));
    assert.ok(review.confidence <= 50);
    assert.ok(review.risks.some((risk) => risk === "Earnings Dec 9 after close"));
    assert.ok(
      review.warnings?.some((warning) => warning.includes("market bias confidence is 32")),
    );
  });

  it("caps premarket position reviews at 50 and blocks exit and add", () => {
    const signal = {
      symbol: "AVGO",
      score: 8,
      bias: "bullish" as const,
      reasons: [],
      riskFlags: [],
      changePercent: 1.2,
      usingPriorSession: false,
      confidence: 90,
      dataFreshness: "premarket_live" as const,
    };
    const semiconductorStrength = {
      ...neutralSemiconductorStrength(),
      strength: "strong" as const,
      sectorScore: 8,
      bias: "bullish" as const,
      confidence: 90,
      usingPriorSession: false,
    };
    const marketBias = { bias: "bullish" as const, score: 7, confidence: 80, reasons: ["futures up"] };
    const premarket = reviewPosition({
      symbol: "AVGO",
      now: PREMARKET,
      signal,
      marketBias,
      semiconductorStrength,
    });
    const regular = reviewPosition({
      symbol: "AVGO",
      now: new Date("2026-12-03T16:00:00Z"),
      signal,
      marketBias,
      semiconductorStrength,
    });

    assert.ok(regular.confidence > 50);
    assert.equal(premarket.confidence, 50);
    assert.ok(premarket.warnings?.includes("Premarket confidence capped at 50"));
    assert.equal(premarket.action, "hold");
    assert.notEqual(premarket.action, "add");

    const exitReview = reviewPosition({
      symbol: "AVGO",
      now: PREMARKET,
      costBasis: 100,
      currentValue: 70,
      signal: { ...signal, score: 3, bias: "bearish", confidence: 76 },
      marketBias: { bias: "bearish", score: 3, confidence: 70, reasons: ["futures down"] },
      semiconductorStrength: {
        ...semiconductorStrength,
        strength: "weak",
        bias: "bearish",
        confidence: 70,
      },
    });
    assert.notEqual(exitReview.action, "exit");
    assert.notEqual(exitReview.action, "add");
    assert.equal(exitReview.confidence, 50);
    assert.ok(exitReview.warnings?.includes("Premarket confidence capped at 50"));
  });

  it("does not cap confidence when the market is closed", () => {
    const view = resolveSessionQuote(quote(), CLOSED);
    assert.equal(view.usingPriorSession, false);
    assert.equal(capConfidenceForStaleSession(82, true, CLOSED), 82);
  });
});
