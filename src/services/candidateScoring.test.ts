import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  atrPercent,
  catalystFromArticles,
  chasePenalty,
  earningsRiskText,
  extendedMovePercent,
  extendedMoveRisk,
  guardSuggestedAction,
} from "./candidateScoring.js";
import { stopsFromVolatility } from "./tradeAnalysis.js";
import { tradingDaysUntil } from "../utils/marketSession.js";
import type { OhlcvBar } from "../types/marketResearch.js";

function bar(close: number, range: number): OhlcvBar {
  return {
    date: "2026-12-01",
    open: close,
    high: close + range / 2,
    low: close - range / 2,
    close,
    volume: 1_000_000,
  };
}

describe("candidate catalysts and penalties", () => {
  const now = new Date("2026-12-04T16:00:00Z");

  it("uses the newest headline and leaves the list empty when there is no news", () => {
    const fresh = catalystFromArticles(
      [
        {
          headline: "Stock market today: indexes mixed as a jobs report surprises",
          publishedAt: "2026-12-04T15:30:00Z",
        },
        {
          headline: "Broadcom raises guidance after a strong quarter and adds a long extra clause",
          publishedAt: "2026-12-04T14:00:00Z",
        },
      ],
      now,
      { symbol: "AVGO", companyName: "Broadcom Inc" },
    );
    assert.equal(fresh.catalystScore, 8);
    assert.equal(fresh.catalysts.length, 1);
    assert.match(fresh.catalysts[0]!, /^Broadcom raises guidance/);
    assert.match(fresh.catalysts[0]!, /ago\)$/);
    assert.ok(fresh.catalysts[0]!.length <= 100 + " (2h ago)".length);

    const none = catalystFromArticles([], now, { symbol: "AVGO", companyName: "Broadcom Inc" });
    const unrelated = catalystFromArticles(
      [
        {
          headline: "Stock market today: Dow, S&P 500, Nasdaq mixed",
          publishedAt: "2026-12-04T15:00:00Z",
        },
      ],
      now,
      { symbol: "ANT", companyName: "Amphenol Corporation" },
    );
    assert.equal(unrelated.catalystScore, 2);
    assert.deepEqual(unrelated.catalysts, []);
    assert.equal(none.catalystScore, 2);
    assert.deepEqual(none.catalysts, []);
  });

  it("penalizes an extended up move and blocks buy_watch", () => {
    assert.equal(extendedMovePercent({ premarketChangePercent: 3, sessionChangePercent: 9.2 }), 9.2);
    assert.equal(extendedMovePercent({ premarketChangePercent: -12, sessionChangePercent: 2 }), null);
    assert.equal(chasePenalty(8), 10);
    assert.equal(chasePenalty(15), 20);
    assert.equal(chasePenalty(20), 20);
    assert.equal(extendedMoveRisk(9.2), "Extended move: +9.2% — chasing risk");
    assert.equal(
      guardSuggestedAction({
        action: "buy_watch",
        extended: true,
        weakMarket: false,
        defensive: false,
      }),
      "wait_for_trigger",
    );
  });

  it("downgrades non-defensive names in a weak market and keeps a defensive ETF", () => {
    assert.equal(
      guardSuggestedAction({
        action: "buy_watch",
        extended: false,
        weakMarket: true,
        defensive: false,
      }),
      "wait_for_trigger",
    );
    assert.equal(
      guardSuggestedAction({
        action: "buy_watch",
        extended: false,
        weakMarket: true,
        defensive: true,
      }),
      "buy_watch",
    );
    assert.equal(earningsRiskText(1), "Earnings in 1 day");
    assert.equal(earningsRiskText(2), "Earnings in 2 days");
  });

  it("counts trading days and ignores weekends", () => {
    const friday = new Date("2026-12-04T16:00:00Z");
    assert.equal(tradingDaysUntil("2026-12-04", friday), 0);
    assert.equal(tradingDaysUntil("2026-12-07", friday), 1);
    assert.equal(tradingDaysUntil("2026-12-08", friday), 2);
    assert.equal(tradingDaysUntil("2026-12-03", friday), null);
  });

  it("sizes stops from each symbol's volatility inside 3–10%", () => {
    const quiet = stopsFromVolatility({ entryLow: 100, entryHigh: 100, atrPercent: 1.2 });
    const wide = stopsFromVolatility({ entryLow: 100, entryHigh: 100, atrPercent: 6.4 });
    const extreme = stopsFromVolatility({ entryLow: 100, entryHigh: 100, atrPercent: 18 });
    assert.equal(quiet.stopLoss.percentRisk, 3);
    assert.equal(wide.stopLoss.percentRisk, 6.4);
    assert.equal(extreme.stopLoss.percentRisk, 10);
    assert.notEqual(quiet.stopLoss.percentRisk, wide.stopLoss.percentRisk);
    assert.equal(wide.riskReward.target1RR, 1.5);
    assert.equal(wide.riskReward.target2RR, 2.5);
    assert.equal(wide.riskReward.target3RR, 4);
    assert.ok(wide.profitTargets.target1 > quiet.profitTargets.target1);

    const bars = Array.from({ length: 16 }, (_, index) => bar(100, index % 2 === 0 ? 2 : 6));
    const percent = atrPercent(bars);
    assert.ok(percent != null && percent > 2 && percent < 8);
  });
});
