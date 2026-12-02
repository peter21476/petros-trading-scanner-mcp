import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  approximateDelta,
  expectedMoveFromIv,
  firstExpirationInWindow,
  interpretContract,
  isReliableAtmContract,
  IV_INSUFFICIENT_RECOMMENDATION,
  ivVsHvRecommendation,
  percentileBelow,
  rollingHistoricalVolatility,
  summarizeReliableAtmIv,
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

  it("computes percentile of a value inside its own series", () => {
    assert.equal(percentileBelow([10, 20, 30, 40], 25), 50);
  });

  it("picks the first expiration 14-45 days out", () => {
    const selected = firstExpirationInWindow([
      { expiration: "2026-12-09", daysToExpiration: 7 },
      { expiration: "2026-12-12", daysToExpiration: 10 },
      { expiration: "2026-12-18", daysToExpiration: 16 },
      { expiration: "2026-12-31", daysToExpiration: 29 },
      { expiration: "2027-02-19", daysToExpiration: 79 },
    ]);
    assert.equal(selected?.expiration, "2026-12-18");
    assert.equal(selected?.daysToExpiration, 16);
  });

  it("rejects near-zero IV and locked quotes", () => {
    const spot = 341.86;
    const stale = {
      strike: 340,
      impliedVolatility: 0.00001,
      bid: 0,
      ask: 0,
      volume: 2297,
      openInterest: 100,
    };
    assert.equal(isReliableAtmContract(stale, spot), false);
    assert.equal(
      isReliableAtmContract({ ...stale, impliedVolatility: 0.0117, bid: 1.2, ask: 1.4 }, spot),
      false,
    );
    assert.equal(
      isReliableAtmContract(
        { strike: 340, impliedVolatility: 0.32, bid: 1.2, ask: 1.4, volume: 0, openInterest: 0 },
        spot,
      ),
      false,
    );
    assert.equal(
      isReliableAtmContract(
        { strike: 300, impliedVolatility: 0.32, bid: 1.2, ask: 1.4, volume: 10, openInterest: 10 },
        spot,
      ),
      false,
    );
    assert.equal(
      isReliableAtmContract(
        { strike: 340, impliedVolatility: 0.05, bid: 1.2, ask: 1.4, volume: 0, openInterest: 8 },
        spot,
      ),
      true,
    );
  });

  it("returns null IV when fewer than 4 contracts qualify", () => {
    const spot = 100;
    const valid = {
      strike: 100,
      impliedVolatility: 0.25,
      bid: 1,
      ask: 1.2,
      volume: 10,
      openInterest: 10,
    };
    const sample = summarizeReliableAtmIv([valid, valid, valid], spot);
    assert.equal(sample.contractsUsed, 3);
    assert.equal(sample.currentIV, null);
    assert.equal(sample.confidence, null);

    const low = summarizeReliableAtmIv([valid, valid, valid, valid], spot);
    assert.equal(low.contractsUsed, 4);
    assert.equal(low.confidence, "low");
    assert.equal(low.currentIV, 25);

    const enough = summarizeReliableAtmIv(
      Array.from({ length: 8 }, (_, index) => ({
        ...valid,
        impliedVolatility: 0.2 + index * 0.01,
      })),
      spot,
    );
    assert.equal(enough.contractsUsed, 8);
    assert.equal(enough.confidence, "high");
    assert.ok(enough.currentIV != null && enough.currentIV >= 20 && enough.currentIV <= 30);
  });

  it("words the IV versus HV note without trade signals", () => {
    assert.equal(ivVsHvRecommendation(1.35, "high"), "IV above recent realized volatility");
    assert.equal(ivVsHvRecommendation(0.8, "low"), "IV below recent realized volatility");
    assert.equal(ivVsHvRecommendation(1, "high"), "IV in line with recent realized volatility");
    assert.equal(ivVsHvRecommendation(1.35, null), IV_INSUFFICIENT_RECOMMENDATION);
    assert.equal(ivVsHvRecommendation(null, "low"), IV_INSUFFICIENT_RECOMMENDATION);
    for (const text of [
      ivVsHvRecommendation(1.35, "high"),
      ivVsHvRecommendation(0.8, "low"),
      IV_INSUFFICIENT_RECOMMENDATION,
    ]) {
      assert.doesNotMatch(text, /cheap|expensive|strong buy/i);
    }
  });

  it("computes expected move from the selected expiration", () => {
    assert.equal(expectedMoveFromIv(100, 20, 36.5), 6.32);
    assert.equal(expectedMoveFromIv(100, 20, 0), null);
  });
});
