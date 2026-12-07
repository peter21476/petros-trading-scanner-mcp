import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPortfolioRotationPlan } from "./portfolioRotation.js";
import { portfolioFromAccountContext } from "./portfolio.js";
import { selectUniverseSymbols } from "./bestTradesToday.js";
import type { BestTradeCandidate } from "../types/trading.js";

function mockCandidate(
  symbol: string,
  convictionScore: number,
  suggestedAction: BestTradeCandidate["suggestedAction"],
): BestTradeCandidate {
  return {
    rank: 1,
    symbol,
    companyName: symbol,
    currentPrice: 100,
    bias: "bullish",
    setupType: "momentum",
    convictionScore,
    suggestedAction,
    entryZone: { low: 99, high: 101, rationale: "test" },
    stopLoss: { price: 97, percentRisk: 3, rationale: "test" },
    profitTargets: { target1: 103, target2: 106 },
    riskReward: { target1RR: 1.5, target2RR: 2.5 },
    scores: {
      momentumScore: 8,
      relativeStrengthScore: 8,
      volumeScore: 7,
      catalystScore: 7,
      trendScore: 7,
      riskRewardScore: 8,
      liquidityScore: 9,
      marketAlignmentScore: 8,
    },
    catalysts: ["Unusual volume"],
    risks: ["Verify quotes with broker"],
    whyThisTrade: "Test candidate",
    invalidationConditions: ["Breaks below stop"],
  };
}

describe("best trades universe", () => {
  it("keeps the 40 highest-volume movers", () => {
    const movers = Array.from({ length: 60 }, (_, index) => ({
      symbol: `S${index}`,
      volume: 1000 - index,
      changePercent: index,
    }));
    const selected = selectUniverseSymbols(movers, 40);
    assert.equal(selected.length, 40);
    assert.equal(selected[0], "S0");
    assert.equal(selected[39], "S39");
    assert.equal(selected.includes("S40"), false);
  });

  it("drops SPY and QQQ from ranked candidates", () => {
    const selected = selectUniverseSymbols(
      [
        { symbol: "SPY", volume: 9_000_000, changePercent: 1 },
        { symbol: "QQQ", volume: 8_000_000, changePercent: 1 },
        { symbol: "NVDA", volume: 100, changePercent: 2 },
      ],
      10,
    );
    assert.equal(selected.includes("SPY"), false);
    assert.equal(selected.includes("QQQ"), false);
    assert.equal(selected[0], "NVDA");
  });

  it("breaks volume ties with absolute momentum", () => {
    const selected = selectUniverseSymbols(
      [
        { symbol: "LOW", volume: 10, changePercent: 0.2 },
        { symbol: "HIGH", volume: 10, changePercent: -4 },
      ],
      1,
    );
    assert.deepEqual(selected, ["HIGH"]);
  });
});

describe("portfolio and rotation", () => {
  it("portfolioFromAccountContext builds snapshot from connector data", () => {
    const snapshot = portfolioFromAccountContext({
      accountValue: 90.04,
      buyingPower: 0,
      equityPositions: [
        {
          symbol: "SOXL",
          shares: 0.182748,
          averageCost: 273.6,
          currentValue: 40,
          marketValue: 40,
        },
        {
          symbol: "AMD",
          shares: 0.095706,
          averageCost: 522.43,
          currentValue: 50,
          marketValue: 50,
        },
      ],
      optionPositions: [],
    });

    assert.ok(snapshot);
    assert.equal(snapshot!.buyingPower, 0);
    assert.equal(snapshot!.equityPositions.length, 2);
    assert.equal(snapshot!.source, "account_context");
  });

  it("buildPortfolioRotationPlan handles zero buying power", () => {
    const portfolio = portfolioFromAccountContext({
      accountValue: 90.04,
      buyingPower: 0,
      equityPositions: [
        {
          symbol: "SOXL",
          shares: 0.18,
          averageCost: 273.6,
          currentValue: 40,
        },
        {
          symbol: "AMD",
          shares: 0.09,
          averageCost: 522.43,
          currentValue: 50,
        },
      ],
    })!;

    const results = [
      mockCandidate("NVDA", 91, "buy_watch"),
      mockCandidate("AMD", 62, "wait_for_trigger"),
      mockCandidate("SOXL", 38, "trim"),
    ];

    const plan = buildPortfolioRotationPlan({
      portfolio,
      results,
      heldSymbols: new Set(["SOXL", "AMD"]),
    });

    assert.equal(plan.canBuyNow, false);
    assert.equal(plan.buyingPower, 0);
    assert.ok(plan.summary.includes("No buying power"));
    assert.ok(plan.positionsToAvoidAdding.includes("SOXL"));
  });
});
