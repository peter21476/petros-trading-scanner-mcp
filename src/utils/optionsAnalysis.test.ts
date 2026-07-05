import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approximateDelta,
  interpretContract,
  interpretIvRank,
  ivRecommendation,
  percentileBelow,
  rollingHistoricalVolatility,
} from "../utils/optionsAnalysis.js";

describe("optionsAnalysis", () => {
  it("approximates call delta by moneyness", () => {
    assert.equal(approximateDelta("call", 90, 100), 0.75);
    assert.equal(approximateDelta("call", 110, 100), 0.25);
    assert.equal(approximateDelta("call", 100, 100), 0.5);
  });

  it("builds contract interpretation string", () => {
    const text = interpretContract("call", 100, 100, 45, 0.5, 0.35, 4.2);
    assert.match(text, /medium-term/);
    assert.match(text, /4\.2%/);
  });

  it("computes rolling historical volatility", () => {
    const closes = Array.from({ length: 60 }, (_, index) => 100 + Math.sin(index / 5));
    const hv = rollingHistoricalVolatility(closes, 30);
    const last = hv.at(-1);
    assert.ok(last != null && Number.isFinite(last));
    assert.ok(last! > 0);
  });

  it("computes IV percentile", () => {
    assert.equal(percentileBelow([10, 20, 30, 40], 25), 50);
  });

  it("interprets IV rank bands", () => {
    assert.match(interpretIvRank(85), /very_high/);
    assert.match(interpretIvRank(15), /low/);
    assert.match(ivRecommendation(85), /Avoid buying/);
  });
});
