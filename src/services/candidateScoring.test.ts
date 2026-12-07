import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyGapDiscipline,
  atrPercent,
  catalystFromArticles,
  chasePenalty,
  assessVolumeScore,
  classifyCatalystSentiment,
  earlySessionVolumeNote,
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
import {
  baselineFromPrint,
  chooseListingBaseline,
  clearTrustedBaselines,
  previousSessionClose,
  selectPriceBaseline,
  listedWithinDays,
  reviewDisplayedChange,
} from "./quoteBaseline.js";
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
          headline: "Broadcom wins a supply contract after a strong quarter and adds a long extra clause",
          publishedAt: "2026-12-04T14:00:00Z",
          source: "Reuters",
        },
      ],
      now,
      { symbol: "AVGO", companyName: "Broadcom Inc" },
    );
    assert.equal(fresh.catalystScore, 8);
    assert.equal(fresh.catalystSentiment, "positive");
    assert.equal(fresh.catalystSource, "Reuters");
    assert.equal(fresh.catalysts.length, 1);
    assert.match(fresh.catalysts[0]!, /^Broadcom wins a supply contract/);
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
    assert.equal(none.catalystSentiment, null);
    assert.equal(none.catalystSource, null);
    assert.deepEqual(none.catalysts, []);
  });

  it("rejects a market roundup even when the source tags the symbol", () => {
    const at = new Date("2026-12-07T14:00:00Z");
    const roundup = catalystFromArticles(
      [
        {
          headline:
            "Dow, S&P 500, Nasdaq Futures Mixed After Trump Calls for a 'Giant' Fed Rate Cut",
          publishedAt: "2026-12-07T13:00:00Z",
          source: "Yahoo Finance",
        },
      ],
      at,
      { symbol: "MOD", companyName: "Modexus Solutions" },
    );
    assert.equal(roundup.catalystScore, 2);
    assert.deepEqual(roundup.catalysts, []);

    const taggedOnly = catalystFromArticles(
      [
        {
          headline: "Industrial supplier wins a multi-year contract",
          publishedAt: "2026-12-07T13:00:00Z",
          source: "Yahoo Finance",
        },
      ],
      at,
      { symbol: "MOD", companyName: "Modexus Solutions" },
    );
    assert.equal(taggedOnly.catalystScore, 2);
    assert.deepEqual(taggedOnly.catalysts, []);
    assert.equal(taggedOnly.catalystSource, null);
  });

  it("keeps a headline only for symbols named in the title and scores its direction", () => {
    const at = new Date("2026-12-07T14:00:00Z");
    const broadcom = {
      headline: "Broadcom wins a new AI contract",
      publishedAt: "2026-12-07T13:00:00Z",
      source: "Reuters",
    };
    const amd = catalystFromArticles([broadcom], at, {
      symbol: "AMD",
      companyName: "Advanced Micro Devices",
    });
    const avgo = catalystFromArticles([broadcom], at, {
      symbol: "AVGO",
      companyName: "Broadcom Inc",
    });
    assert.equal(amd.catalystScore, 2);
    assert.deepEqual(amd.catalysts, []);
    assert.equal(avgo.catalystScore, 8);
    assert.equal(avgo.catalystSentiment, "positive");
    assert.equal(avgo.catalystSource, "Reuters");

    const amazonOnly = {
      headline: "Amazon wins a cloud contract",
      publishedAt: "2026-12-07T13:00:00Z",
      source: "Bloomberg",
    };
    const googl = catalystFromArticles([amazonOnly], at, { symbol: "GOOGL" });
    const amzn = catalystFromArticles([amazonOnly], at, { symbol: "AMZN" });
    assert.deepEqual(googl.catalysts, []);
    assert.equal(amzn.catalystScore, 8);
    assert.match(amzn.catalysts[0]!, /^Amazon wins/);

    const bothNamed = {
      headline: "Alphabet and Amazon win approval for a joint cloud deal",
      publishedAt: "2026-12-07T13:00:00Z",
      source: "Bloomberg",
    };
    const googlNamed = catalystFromArticles([bothNamed], at, { symbol: "GOOGL" });
    const amznNamed = catalystFromArticles([bothNamed], at, { symbol: "AMZN" });
    assert.equal(googlNamed.catalysts.length, 1);
    assert.equal(amznNamed.catalysts.length, 1);
    assert.equal(googlNamed.catalystSentiment, "positive");

    const roundup = {
      headline: "Premarket Movers: Gainers and Losers Include AMD and NVDA",
      publishedAt: "2026-12-07T13:00:00Z",
      source: "Yahoo Finance",
    };
    const amdRoundup = catalystFromArticles([roundup], at, { symbol: "AMD" });
    assert.equal(amdRoundup.catalystScore, 2);
    assert.deepEqual(amdRoundup.catalysts, []);

    const negative = catalystFromArticles(
      [
        {
          headline: "Anthropic faces a probe over training data",
          publishedAt: "2026-12-07T13:00:00Z",
          source: "WSJ",
        },
      ],
      at,
      { symbol: "ANT" },
    );
    assert.equal(negative.catalystSentiment, "negative");
    assert.equal(negative.catalystScore, 1);
    assert.equal(negative.catalystSource, "WSJ");

    const mild = catalystFromArticles(
      [
        {
          headline: "Meta gets a downgrade from a major broker",
          publishedAt: "2026-12-07T13:00:00Z",
        },
      ],
      at,
      { symbol: "META" },
    );
    assert.equal(mild.catalystSentiment, "negative");
    assert.equal(mild.catalystScore, 2);

    assert.equal(
      classifyCatalystSentiment("MSFT Suffers Worst Week In Over 6 Years").sentiment,
      "negative",
    );
    assert.equal(
      classifyCatalystSentiment("IonQ Secures a Multi-Year Enterprise Contract").sentiment,
      "positive",
    );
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
    assert.equal(
      earningsRiskText(3, { date: "2026-12-10", time: "after_close" }),
      "Earnings in 3 days (Dec 10, after close)",
    );
    assert.equal(
      earningsRiskText(2, { date: "2026-12-09", time: "before_open" }),
      "Earnings in 2 days (Dec 9, before open)",
    );
  });

  it("caps a +9%, +16%, and +30% gap and avoids a -18% gap down", () => {
    const move = (change: number) =>
      applyGapDiscipline({
        convictionScore: 80,
        suggestedAction: "buy_watch",
        setupType: "momentum",
        premarketChangePercent: change,
        sessionChangePercent: 0.4,
      });

    const nine = move(9);
    const dropped = 80 - nine.convictionScore;
    assert.ok(dropped >= 10 && dropped <= 20);
    assert.notEqual(nine.suggestedAction, "buy_watch");
    assert.equal(nine.setupType, "momentum");
    assert.equal(extendedMoveRisk(9), "Extended move: +9.0% — chasing risk");

    const sixteen = move(16);
    assert.ok(sixteen.convictionScore <= 50);
    assert.notEqual(sixteen.suggestedAction, "buy_watch");
    assert.notEqual(sixteen.setupType, "gap_chase");

    const thirty = move(30);
    assert.ok(thirty.convictionScore <= 40);
    assert.equal(thirty.suggestedAction, "avoid");
    assert.equal(thirty.setupType, "gap_chase");

    const down = move(-18);
    assert.equal(down.suggestedAction, "avoid");
    assert.equal(down.setupType, "avoid");

    const ranked = [
      { symbol: "MOD", convictionScore: thirty.convictionScore },
      { symbol: "COST", convictionScore: 62 },
    ].sort((left, right) => right.convictionScore - left.convictionScore);
    assert.equal(ranked[0]?.symbol, "COST");
  });

  it("counts trading days and ignores weekends", () => {
    const friday = new Date("2026-12-04T16:00:00Z");
    assert.equal(tradingDaysUntil("2026-12-04", friday), 0);
    assert.equal(tradingDaysUntil("2026-12-07", friday), 1);
    assert.equal(tradingDaysUntil("2026-12-08", friday), 2);
    assert.equal(tradingDaysUntil("2026-12-03", friday), null);
  });

  it("scores a one-ATR drop near 0-2 and a 1% move off a saturated 10", () => {
    const down = momentumScoreFromMoves({ sessionMove: -5.6, atrPct: 3 });
    assert.ok(down != null && down <= 2);
    const up = momentumScoreFromMoves({ sessionMove: 1, atrPct: 1.5 });
    assert.ok(up != null && up > 5 && up < 8);
    const oneAtr = momentumScoreFromMoves({ sessionMove: 2, atrPct: 2 });
    assert.ok(oneAtr != null && oneAtr >= 7 && oneAtr <= 8);
    const stillDown = momentumScoreFromMoves({
      sessionMove: -5.02,
      atrPct: 2,
      fiveDayReturn: 20,
      twentyDayReturn: 20,
    });
    assert.ok(stillDown != null && stillDown <= 2);
    const mildDown = momentumScoreFromMoves({
      sessionMove: -1,
      atrPct: 2,
      fiveDayReturn: 30,
      twentyDayReturn: 30,
    });
    assert.ok(mildDown != null && mildDown < 5);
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
    const early = assessVolumeScore({
      printVolume: 2_000_000,
      averageVolume: 12_000_000,
      easternMinutes: 9 * 60 + 33,
      session: "regular",
    });
    assert.equal(early.score, null);
    assert.equal(early.note, "early session");
    assert.equal(earlySessionVolumeNote("regular", 9 * 60 + 33), "early session");
    const opened = assessVolumeScore({
      printVolume: 2_000_000,
      averageVolume: 12_000_000,
      easternMinutes: 10 * 60 + 1,
      session: "regular",
    });
    assert.ok(opened.score != null);
    assert.equal(opened.note, null);
    assert.equal(
      assessVolumeScore({
        printVolume: null,
        averageVolume: 12_000_000,
        easternMinutes: 10 * 60 + 1,
        session: "regular",
      }).note,
      "session volume unavailable",
    );
    assert.equal(
      assessVolumeScore({
        printVolume: 2_000_000,
        averageVolume: null,
        easternMinutes: 10 * 60 + 1,
        session: "regular",
      }).note,
      "average volume unavailable",
    );
    assert.equal(earlySessionVolumeNote("regular", 10 * 60 + 5), null);
    assert.equal(earlySessionVolumeNote("premarket", 8 * 60 + 32), null);
  });

  it("flags a previous close that no longer matches the last trusted baseline", () => {
    clearTrustedBaselines();
    const premarket = reviewDisplayedChange({
      symbol: "ANT",
      current: baselineFromPrint({
        source: "premarket",
        price: 118.75,
        changePercent: -5.75,
        previousClose: 83,
      }),
      commit: true,
    });
    assert.equal(premarket.suspect, false);
    assert.equal(premarket.baselines.length, 0);

    const opened = reviewDisplayedChange({
      symbol: "ANT",
      current: baselineFromPrint({
        source: "Finnhub",
        price: 114.6,
        changePercent: 38.07,
        previousClose: 83,
      }),
      commit: true,
    });
    assert.equal(opened.suspect, true);
    assert.equal(opened.baselines.length, 2);
    assert.equal(opened.baselines[0]?.previousClose, 83);
    assert.ok(Math.abs((opened.baselines[1]?.previousClose ?? 0) - 125.99) < 0.02);

    const stillBad = reviewDisplayedChange({
      symbol: "ANT",
      current: baselineFromPrint({
        source: "Finnhub",
        price: 114.6,
        changePercent: 38.07,
        previousClose: 83,
      }),
      commit: true,
    });
    assert.equal(stillBad.suspect, true);

    clearTrustedBaselines();
    reviewDisplayedChange({
      symbol: "ANT",
      current: baselineFromPrint({
        source: "premarket",
        price: 118.75,
        changePercent: -5.75,
      }),
      commit: true,
    });
    const realMove = reviewDisplayedChange({
      symbol: "ANT",
      current: baselineFromPrint({
        source: "Nasdaq",
        price: 140,
        changePercent: 11.12,
        previousClose: 125.99,
      }),
      commit: true,
    });
    assert.equal(realMove.suspect, false);

    clearTrustedBaselines();
    const secondSource = reviewDisplayedChange({
      symbol: "ANT",
      current: baselineFromPrint({
        source: "Finnhub",
        price: 114.6,
        changePercent: 38.07,
        previousClose: 83,
      }),
      alternate: baselineFromPrint({
        source: "Nasdaq",
        price: 114.6,
        changePercent: -9.05,
        previousClose: 126,
      }),
      commit: true,
    });
    assert.equal(secondSource.suspect, true);
    assert.equal(secondSource.baselines[1]?.source, "Nasdaq");
    clearTrustedBaselines();
  });

  it("uses the recent-listing close that matches the previous call", () => {
    assert.equal(listedWithinDays("2026-11-20", new Date("2026-12-07T15:00:00Z"), 30), true);
    assert.equal(listedWithinDays("2026-10-01", new Date("2026-12-07T15:00:00Z"), 30), false);
    const chosen = chooseListingBaseline({
      symbol: "ANT",
      livePrice: 114.6,
      previousCall: {
        source: "premarket",
        price: 118.75,
        previousClose: 125.99,
        changePercent: -5.75,
      },
      candidates: [
        { source: "Finnhub", price: 114.6, previousClose: 80.42, changePercent: 42.5 },
        { source: "premarket", price: 118.75, previousClose: 125.99, changePercent: -5.75 },
      ],
      dailyBarClose: 125.99,
    });
    assert.equal(chosen.applied, true);
    assert.equal(chosen.previousClose, 125.99);
    assert.ok(chosen.changePercent != null && Math.abs(chosen.changePercent - -9.04) < 0.05);
    const ipoOnly = chooseListingBaseline({
      symbol: "ANT",
      livePrice: 114.6,
      previousCall: {
        source: "premarket",
        price: 118.75,
        previousClose: 125.99,
        changePercent: -5.75,
      },
      candidates: [{ source: "Finnhub", price: 114.6, previousClose: 80.42, changePercent: 42.5 }],
    });
    assert.equal(ipoOnly.applied, true);
    assert.equal(ipoOnly.changePercent, null);
  });

  it("keeps the close that matches the prior scanner change and drops a disagreeing set", () => {
    const agreed = selectPriceBaseline({
      symbol: "ANT",
      price: 119,
      candidates: { finnhub: 83.2, nasdaq: 126 },
      referenceChangePercent: -5.75,
      recentListing: true,
      dailyBarClose: 126,
    });
    assert.equal(agreed.dataQuality, "ok");
    assert.equal(agreed.previousClose, 126);
    assert.equal(agreed.dataQualityReason, null);
    assert.ok(agreed.changePercent != null && Math.abs(agreed.changePercent - -5.56) < 0.1);

    const disagreed = selectPriceBaseline({
      symbol: "ANT",
      price: 119,
      candidates: { finnhub: 83.2, yahoo: 200 },
      referenceChangePercent: -5.75,
    });
    assert.equal(disagreed.dataQuality, "suspect");
    assert.equal(disagreed.changePercent, null);
    assert.equal(disagreed.momentumScore, null);
    assert.match(disagreed.dataQualityReason ?? "", /finnhub/i);
    assert.match(disagreed.dataQualityReason ?? "", /yahoo/i);
  });

  it("uses the daily bar close and drops a quote close more than 10% away", () => {
    const agreed = selectPriceBaseline({
      symbol: "ANT",
      price: 117.05,
      candidates: { finnhub: 83, nasdaq: 126 },
      referenceChangePercent: null,
      dailyBarClose: 126,
    });
    assert.equal(agreed.dataQuality, "ok");
    assert.equal(agreed.previousClose, 126);
    assert.equal(agreed.dataQualityReason, null);
    assert.ok(agreed.changePercent != null && Math.abs(agreed.changePercent - -7.1) < 0.05);

    const missingBar = selectPriceBaseline({
      symbol: "ANT",
      price: 117.05,
      candidates: { finnhub: 83, nasdaq: 126 },
      referenceChangePercent: null,
      dailyBarClose: null,
    });
    assert.equal(missingBar.dataQuality, "suspect");
    assert.equal(missingBar.changePercent, null);
    assert.equal(missingBar.momentumScore, null);
    assert.match(missingBar.dataQualityReason ?? "", /finnhub/i);
    assert.match(missingBar.dataQualityReason ?? "", /nasdaq/i);

    const extreme = selectPriceBaseline({
      symbol: "ANT",
      price: 117.05,
      candidates: { finnhub: 83, nasdaq: 83 },
      referenceChangePercent: null,
      dailyBarClose: 83,
    });
    assert.equal(extreme.dataQuality, "suspect");
    assert.equal(extreme.changePercent, null);
    assert.equal(extreme.momentumScore, null);

    const sessionClose = previousSessionClose(
      [
        { date: "2026-12-04T21:00:00.000Z", close: 126 },
        { date: "2026-12-07T15:00:00.000Z", close: 117.05 },
      ],
      new Date("2026-12-07T15:20:00.000Z"),
    );
    assert.equal(sessionClose, 126);
    const midnightStamp = previousSessionClose(
      [
        { date: "2026-12-04T00:00:00.000Z", close: 126 },
        { date: "2026-12-07T00:00:00.000Z", close: 117.05 },
      ],
      new Date("2026-12-07T15:20:00.000Z"),
    );
    assert.equal(midnightStamp, 126);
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
