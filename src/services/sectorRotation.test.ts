import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { easternWallTimeToUtc } from "../utils/marketSession.js";
import type { OhlcvBar } from "../types/marketResearch.js";
import {
  buildRotationTheme,
  buildVolumeRatio,
  PREMARKET_VOLUME_NOTE,
  premarketVolumeReading,
  profileVolumeFraction,
  regularSessionProgress,
  uShapedVolumeFraction,
  type RotationThemeInput,
} from "./sectorRotation.js";

function sector(etf: string, name: string, changePercent: number | null): RotationThemeInput {
  return { etf, name, changePercent };
}

const TAPE: RotationThemeInput[] = [
  sector("XLV", "Healthcare", 2.1),
  sector("XLU", "Utilities", 1.4),
  sector("XLP", "Consumer Staples", 1.1),
  sector("XLRE", "Real Estate", 0.8),
  sector("XLF", "Financials", 1.1),
  sector("XLI", "Industrials", 0.2),
  sector("XLY", "Consumer Discretionary", -0.3),
  sector("XLB", "Materials", 0.4),
  sector("XLK", "Technology", -1.5),
  sector("XLC", "Communication Services", -0.7),
  sector("XLE", "Energy", 1.6),
];

function bar(dateKey: string, hour: number, minute: number, volume: number): OhlcvBar {
  return {
    date: easternWallTimeToUtc(dateKey, hour, minute).toISOString(),
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    volume,
  };
}

describe("sector rotation theme", () => {
  it("labels a defensive tape and keeps energy out of the leader list", () => {
    const theme = buildRotationTheme(TAPE);
    assert.equal(theme.defensiveAvg, 1.35);
    assert.equal(theme.growthAvg, -1.1);
    assert.equal(theme.cyclicalAvg, 0.35);
    assert.equal(theme.spread, 1.48);
    assert.equal(
      theme.rotationTheme,
      "Defensive rotation: Healthcare and Utilities leading, Technology and Communication Services lagging. Energy +1.6%",
    );
  });

  it("labels risk-on when growth and cyclicals lead by at least 0.75", () => {
    const theme = buildRotationTheme(
      TAPE.map((item) => ({
        ...item,
        changePercent: item.etf === "XLE" ? 0.4 : item.changePercent == null ? null : -item.changePercent,
      })),
    );
    assert.ok((theme.spread ?? 0) <= -0.75);
    assert.equal(theme.rotationTheme.startsWith("Risk-on rotation"), true);
    assert.equal(theme.rotationTheme.includes("Energy"), false);
  });

  it("labels a narrow spread as mixed", () => {
    const flat = TAPE.map((item) => ({ ...item, changePercent: item.etf === "XLK" ? -0.2 : 0.2 }));
    const theme = buildRotationTheme(flat);
    assert.ok(theme.spread != null && Math.abs(theme.spread) < 0.75);
    assert.equal(theme.rotationTheme.startsWith("Mixed / no clear rotation"), true);
  });

  it("prefixes a prior-session theme and does not present it as the current session", () => {
    const theme = buildRotationTheme(TAPE, true);
    assert.equal(theme.rotationTheme.startsWith("Based on prior-session close. Defensive rotation"), true);
  });
});

describe("time-adjusted sector volume", () => {
  it("follows the U-shaped session curve", () => {
    assert.equal(uShapedVolumeFraction(0), 0);
    assert.equal(uShapedVolumeFraction(60), 0.15);
    assert.equal(uShapedVolumeFraction(150), 0.35);
    assert.equal(uShapedVolumeFraction(270), 0.6);
    assert.equal(uShapedVolumeFraction(390), 1);
    assert.ok(Math.abs(uShapedVolumeFraction(53) - 0.15 * (53 / 60)) < 1e-12);
  });

  it("turns a normal 10:30 print of 15% of the day into a ratio near 1", () => {
    const atTenThirty = new Date("2026-12-02T15:30:00.000Z");
    const progress = regularSessionProgress(atTenThirty);
    assert.equal(progress.tooEarly, false);
    assert.equal(progress.minutesSinceOpen, 60);
    assert.equal(progress.fallbackFraction, 0.15);

    const reading = buildVolumeRatio({
      todayVolume: 1_500_000,
      fullDayAverage: 10_000_000,
      expectedFraction: progress.fallbackFraction,
      tooEarly: progress.tooEarly,
    });
    assert.equal(reading.volumeVsFullDayAvg, 0.15);
    assert.equal(reading.volumeRatio, 1);
    assert.equal(reading.volumeRatioTimeAdjusted, 1);
    assert.equal(reading.volumeRatioNote, null);
  });

  it("explains a missing premarket volume ratio", () => {
    const reading = premarketVolumeReading(new Date("2026-12-07T13:32:00.000Z"));
    assert.ok(reading);
    assert.equal(reading.volumeRatio, null);
    assert.equal(reading.volumeRatioTimeAdjusted, null);
    assert.equal(reading.volumeRatioNote, PREMARKET_VOLUME_NOTE);
    assert.equal(reading.volumeRatioNote, "premarket: volume ratio not meaningful");
    assert.equal(premarketVolumeReading(new Date("2026-12-02T15:30:00.000Z")), null);
  });

  it("withholds the ratio in the first 20 minutes", () => {
    const atNineForty = new Date("2026-12-02T14:40:00.000Z");
    const progress = regularSessionProgress(atNineForty);
    assert.equal(progress.tooEarly, true);
    const reading = buildVolumeRatio({
      todayVolume: 200_000,
      fullDayAverage: 10_000_000,
      expectedFraction: null,
      tooEarly: true,
    });
    assert.equal(reading.volumeRatio, null);
    assert.equal(reading.volumeRatioTimeAdjusted, null);
    assert.equal(reading.volumeVsFullDayAvg, 0.02);
    assert.equal(
      reading.volumeRatioNote,
      "Too early in the session for a reliable volume ratio.",
    );
  });

  it("uses a 20-day intraday profile when the bars are available", () => {
    const days = ["2026-11-24", "2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01"];
    const bars = days.flatMap((dateKey) => [
      bar(dateKey, 9, 30, 150_000),
      bar(dateKey, 15, 30, 850_000),
    ]);
    const now = new Date("2026-12-02T15:30:00.000Z");
    const fraction = profileVolumeFraction(bars, now, 60);
    assert.ok(fraction != null && Math.abs(fraction - 0.15) < 1e-9);
    const reading = buildVolumeRatio({
      todayVolume: 150_000,
      fullDayAverage: 1_000_000,
      expectedFraction: fraction,
      tooEarly: false,
    });
    assert.equal(reading.volumeRatioTimeAdjusted, 1);
    assert.equal(reading.volumeVsFullDayAvg, 0.15);
  });
});
