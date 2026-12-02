import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { YahooQuote } from "../types/market.js";
import { detectMarketSession } from "./marketSession.js";
import { neutralSemiconductorStrength, reviewPosition } from "../services/scoring.js";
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
    const phase = quoteSession(detectMarketSession());
    if (phase === "premarket" || phase === "regular") {
      assert.ok(review.confidence <= 50);
      assert.ok(review.warnings?.some((warning) => warning.includes("capped at 50")));
    }
  });

  it("does not cap confidence when the market is closed", () => {
    const view = resolveSessionQuote(quote(), CLOSED);
    assert.equal(view.usingPriorSession, false);
    assert.equal(capConfidenceForStaleSession(82, true, CLOSED), 82);
  });
});
