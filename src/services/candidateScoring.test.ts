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
  isGapDown,
  liquidityScoreFromAverage,
  momentumScoreFromMoves,
  volumeScoreTimeAdjusted,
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

  it("drops 10-20 conviction points on a +12% premarket gap and never returns buy_watch", () => {
    const penalty = chasePenalty(12);
    assert.ok(penalty >= 10 && penalty <= 20);
    const conviction = 80 - penalty;
    assert.ok(conviction <= 70 && conviction >= 60);
    assert.equal(extendedMoveRisk(12), "Extended move: +12.0% — chasing risk");
    assert.notEqual(
      guardSuggestedAction({
        action: "buy_watch",
        extended: true,
        weakMarket: false,
        defensive: false,
      }),
      "buy_watch",
    );
    assert.equal(
      extendedMovePercent({ premarketChangePercent: 12, sessionChangePercent: 1 }),
      12,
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

  it("scores falling premarket momentum below flat and a gap-up above it", () => {
    const down = momentumScoreFromMoves({ sessionMove: -5.02 });
    const up = momentumScoreFromMoves({ sessionMove: 3.7 });
    assert.ok(down != null && down < 5);
    assert.ok(up != null && up > 5);
    const stillDown = momentumScoreFromMoves({
      sessionMove: -5.02,
      fiveDayReturn: 20,
      twentyDayReturn: 20,
    });
    assert.ok(stillDown != null && stillDown < 5);
    const blendedDown = momentumScoreFromMoves({
      sessionMove: -1,
      fiveDayReturn: 30,
      twentyDayReturn: 30,
      priceVsMa20: 30,
    });
    assert.ok(blendedDown != null && blendedDown < 5);
    assert.equal(momentumScoreFromMoves({ sessionMove: null }), null);
    assert.equal(isGapDown({ usingPriorSession: false, premarketChangePercent: -5.02 }), true);
    assert.equal(isGapDown({ usingPriorSession: true, premarketChangePercent: -5.02 }), false);
    assert.equal(isGapDown({ usingPriorSession: false, premarketChangePercent: -2 }), false);
  });

  it("uses average daily volume for liquidity and leaves it null when missing", () => {
    assert.equal(liquidityScoreFromAverage({ averageVolume: null, price: 600 }), null);
    assert.equal(liquidityScoreFromAverage({ averageVolume: 0, price: 600 }), null);
    const liquid = liquidityScoreFromAverage({ averageVolume: 12_000_000, price: 600 });
    const thin = liquidityScoreFromAverage({ averageVolume: 50_000, price: 4 });
    assert.ok(liquid != null && liquid > 7);
    assert.ok(thin != null && thin < liquid);
    const adjusted = volumeScoreTimeAdjusted({
      printVolume: 200_000,
      averageVolume: 12_000_000,
      easternMinutes: 8 * 60 + 32,
      session: "premarket",
    });
    assert.ok(adjusted != null && adjusted < 5);
    assert.equal(
      volumeScoreTimeAdjusted({
        printVolume: 200_000,
        averageVolume: null,
        easternMinutes: 8 * 60 + 32,
        session: "premarket",
      }),
      null,
    );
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
