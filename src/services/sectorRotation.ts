import { CACHE_TTL, DEGRADED_CACHE_TTL_MS, getCachedWithMeta } from "./cache.js";
import { fetchYahooChart } from "./yahooChart.js";
import { fetchQuotes } from "./quotes.js";
import { mapWithConcurrency } from "../utils/asyncPool.js";
import {
  detectMarketSession,
  getEasternClock,
  getEasternDateKey,
} from "../utils/marketSession.js";
import { computeAggregateDataFreshness } from "../utils/dataFreshness.js";
import {
  quoteSession,
  resolveSessionQuote,
} from "../utils/sessionQuote.js";
import type { DataFreshness, YahooQuote } from "../types/market.js";
import type { OhlcvBar, SectorRotationItem, SectorRotationResponse } from "../types/marketResearch.js";
import { logger } from "../utils/logger.js";

export const SECTOR_ETFS: Record<string, string> = {
  XLK: "Technology",
  XLF: "Financials",
  XLV: "Healthcare",
  XLE: "Energy",
  XLI: "Industrials",
  XLY: "Consumer Discretionary",
  XLP: "Consumer Staples",
  XLU: "Utilities",
  XLRE: "Real Estate",
  XLB: "Materials",
  XLC: "Communication Services",
};

const DEFENSIVE_ETFS = ["XLV", "XLU", "XLP", "XLRE"] as const;
const GROWTH_ETFS = ["XLK", "XLC"] as const;
const CYCLICAL_ETFS = ["XLY", "XLF", "XLI", "XLB"] as const;
const RISK_ETFS = [...GROWTH_ETFS, ...CYCLICAL_ETFS];

const OPEN_MINUTE = 9 * 60 + 30;
const CLOSE_MINUTE = 16 * 60;
const SESSION_MINUTES = CLOSE_MINUTE - OPEN_MINUTE;
const EARLY_SESSION_MINUTES = 20;
const MIN_PROFILE_DAYS = 5;
const PRIOR_SESSION_THEME = "Based on prior-session close";
const EARLY_VOLUME_NOTE = "Too early in the session for a reliable volume ratio.";
export const PREMARKET_VOLUME_NOTE = "premarket: volume ratio not meaningful";

/** Cumulative share of a full session at each minute-after-the-open knot. */
const U_CURVE_KNOTS = [
  { minute: 0, fraction: 0 },
  { minute: 60, fraction: 0.15 },
  { minute: 150, fraction: 0.35 },
  { minute: 270, fraction: 0.6 },
  { minute: 390, fraction: 1 },
] as const;

export interface RotationThemeInput {
  etf: string;
  name: string;
  changePercent: number | null;
}

export interface RotationTheme {
  rotationTheme: string;
  defensiveAvg: number | null;
  growthAvg: number | null;
  cyclicalAvg: number | null;
  spread: number | null;
}

export interface VolumeRatioReading {
  volumeRatio: number | null;
  volumeRatioTimeAdjusted: number | null;
  volumeVsFullDayAvg: number | null;
  volumeRatioNote: string | null;
}

interface DayVolume {
  dateKey: string;
  bars: Array<{ minute: number; volume: number }>;
  total: number;
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function average(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function signedPercent(value: number): string {
  const rounded = (Math.round(value * 10) / 10).toFixed(1);
  return `${value > 0 ? "+" : ""}${rounded}%`;
}

function sectorBias(
  changePercent: number | null,
  volumeRatio: number | null,
): "bullish" | "neutral" | "bearish" {
  if (changePercent == null) {
    return "neutral";
  }
  const elevatedVolume = (volumeRatio ?? 1) >= 1.1;
  if (changePercent >= 0.35 || (changePercent > 0.1 && elevatedVolume)) {
    return "bullish";
  }
  if (changePercent <= -0.35 || (changePercent < -0.1 && elevatedVolume)) {
    return "bearish";
  }
  return "neutral";
}

export function uShapedVolumeFraction(minutesSinceOpen: number): number {
  const minute = Math.max(0, Math.min(SESSION_MINUTES, minutesSinceOpen));
  for (let index = 1; index < U_CURVE_KNOTS.length; index += 1) {
    const left = U_CURVE_KNOTS[index - 1]!;
    const right = U_CURVE_KNOTS[index]!;
    if (minute <= right.minute) {
      const span = right.minute - left.minute;
      const progress = span === 0 ? 0 : (minute - left.minute) / span;
      return left.fraction + progress * (right.fraction - left.fraction);
    }
  }
  return 1;
}

export function regularSessionProgress(now: Date): {
  tooEarly: boolean;
  minutesSinceOpen: number | null;
  fallbackFraction: number | null;
} {
  const session = detectMarketSession(now);
  if (session === "premarket") {
    return { tooEarly: false, minutesSinceOpen: null, fallbackFraction: null };
  }
  if (session !== "regular") {
    return { tooEarly: false, minutesSinceOpen: SESSION_MINUTES, fallbackFraction: 1 };
  }

  const minutesSinceOpen = getEasternClock(now).minutes - OPEN_MINUTE;
  if (minutesSinceOpen < EARLY_SESSION_MINUTES) {
    return { tooEarly: true, minutesSinceOpen, fallbackFraction: null };
  }
  return {
    tooEarly: false,
    minutesSinceOpen,
    fallbackFraction: uShapedVolumeFraction(minutesSinceOpen),
  };
}

function isCompleteSession(day: DayVolume): boolean {
  const first = day.bars[0]?.minute;
  const last = day.bars[day.bars.length - 1]?.minute;
  if (first == null || last == null) {
    return false;
  }
  return first <= OPEN_MINUTE + 15 && last >= 15 * 60;
}

function regularSessionDays(bars: OhlcvBar[]): DayVolume[] {
  const grouped = new Map<string, Array<{ minute: number; volume: number }>>();
  for (const bar of bars) {
    const clock = getEasternClock(new Date(bar.date));
    if (clock.minutes < OPEN_MINUTE || clock.minutes >= CLOSE_MINUTE) {
      continue;
    }
    const list = grouped.get(clock.dateKey) ?? [];
    list.push({ minute: clock.minutes, volume: bar.volume });
    grouped.set(clock.dateKey, list);
  }

  return [...grouped.entries()]
    .map(([dateKey, dayBars]) => {
      dayBars.sort((left, right) => left.minute - right.minute);
      return {
        dateKey,
        bars: dayBars,
        total: dayBars.reduce((sum, bar) => sum + bar.volume, 0),
      };
    })
    .sort((left, right) => left.dateKey.localeCompare(right.dateKey));
}

/** Average share of the full session that had traded by this minute over the prior 20 days. */
export function profileVolumeFraction(
  bars: OhlcvBar[],
  now: Date,
  minutesSinceOpen: number,
): number | null {
  const todayKey = getEasternDateKey(now);
  const target = OPEN_MINUTE + minutesSinceOpen;
  const days = regularSessionDays(bars)
    .filter((day) => day.dateKey !== todayKey && isCompleteSession(day))
    .slice(-20);
  const fractions: number[] = [];
  for (const day of days) {
    if (day.total <= 0) {
      continue;
    }
    let cumulative = 0;
    for (const bar of day.bars) {
      if (bar.minute <= target) {
        cumulative += bar.volume;
      }
    }
    fractions.push(cumulative / day.total);
  }
  if (fractions.length < MIN_PROFILE_DAYS) {
    return null;
  }
  return average(fractions);
}

export function intradayVolumeBaseline(
  bars: OhlcvBar[],
  now: Date,
): { todayVolume: number | null; fullDayAverage: number | null } {
  const todayKey = getEasternDateKey(now);
  const days = regularSessionDays(bars);
  const prior = days.filter((day) => day.dateKey !== todayKey && isCompleteSession(day)).slice(-20);
  const today = days.find((day) => day.dateKey === todayKey);
  return {
    todayVolume: today && today.total > 0 ? today.total : null,
    fullDayAverage:
      prior.length >= MIN_PROFILE_DAYS ? average(prior.map((day) => day.total)) : null,
  };
}

export function buildVolumeRatio(input: {
  todayVolume: number | null;
  fullDayAverage: number | null;
  expectedFraction: number | null;
  tooEarly: boolean;
}): VolumeRatioReading {
  const raw =
    input.todayVolume != null && input.fullDayAverage != null && input.fullDayAverage > 0
      ? round2(input.todayVolume / input.fullDayAverage)
      : null;
  if (input.tooEarly) {
    return {
      volumeRatio: null,
      volumeRatioTimeAdjusted: null,
      volumeVsFullDayAvg: raw,
      volumeRatioNote: EARLY_VOLUME_NOTE,
    };
  }
  if (
    input.todayVolume == null ||
    input.fullDayAverage == null ||
    input.fullDayAverage <= 0 ||
    input.expectedFraction == null ||
    input.expectedFraction <= 0
  ) {
    return {
      volumeRatio: null,
      volumeRatioTimeAdjusted: null,
      volumeVsFullDayAvg: raw,
      volumeRatioNote: null,
    };
  }
  const adjusted = round2(input.todayVolume / (input.fullDayAverage * input.expectedFraction));
  return {
    volumeRatio: adjusted,
    volumeRatioTimeAdjusted: adjusted,
    volumeVsFullDayAvg: raw,
    volumeRatioNote: null,
  };
}

export function buildRotationTheme(
  sectors: RotationThemeInput[],
  usingPriorSession = false,
): RotationTheme {
  const byEtf = new Map(sectors.map((sector) => [sector.etf, sector.changePercent]));
  const valuesFor = (etfs: readonly string[]): number[] =>
    etfs
      .map((etf) => byEtf.get(etf))
      .filter((value): value is number => value != null);

  const defensiveRaw = average(valuesFor(DEFENSIVE_ETFS));
  const growthRaw = average(valuesFor(GROWTH_ETFS));
  const cyclicalRaw = average(valuesFor(CYCLICAL_ETFS));
  const riskRaw = average(valuesFor(RISK_ETFS));
  const defensiveAvg = defensiveRaw == null ? null : round2(defensiveRaw);
  const growthAvg = growthRaw == null ? null : round2(growthRaw);
  const cyclicalAvg = cyclicalRaw == null ? null : round2(cyclicalRaw);
  const spread =
    defensiveRaw != null && riskRaw != null ? round2(defensiveRaw - riskRaw) : null;

  let label = "Mixed / no clear rotation";
  if (spread != null && spread >= 0.75) {
    label = "Defensive rotation";
  } else if (spread != null && spread <= -0.75) {
    label = "Risk-on rotation";
  }

  const energy = byEtf.get("XLE") ?? null;
  const mentionEnergy = energy != null && Math.abs(energy) >= 1;
  const ranked = sectors
    .filter(
      (sector) =>
        sector.changePercent != null && !(mentionEnergy && sector.etf === "XLE"),
    )
    .sort(
      (left, right) => (right.changePercent ?? -Infinity) - (left.changePercent ?? -Infinity),
    );
  const leaders = ranked.slice(0, 2).map((sector) => sector.name);
  const laggards = ranked.slice(-2).reverse().map((sector) => sector.name);

  let theme = label;
  if (leaders.length > 0 && laggards.length > 0) {
    theme += `: ${leaders.join(" and ")} leading, ${laggards.join(" and ")} lagging`;
  }
  if (mentionEnergy && energy != null) {
    theme += `. Energy ${signedPercent(energy)}`;
  }
  if (usingPriorSession && !theme.startsWith(PRIOR_SESSION_THEME)) {
    theme = `${PRIOR_SESSION_THEME}. ${theme}`;
  }

  return { rotationTheme: theme, defensiveAvg, growthAvg, cyclicalAvg, spread };
}

function latestAsOf(values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) {
      continue;
    }
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && ms >= bestMs) {
      best = new Date(ms).toISOString();
      bestMs = ms;
    }
  }
  return best;
}

function emptyVolume(): VolumeRatioReading {
  return {
    volumeRatio: null,
    volumeRatioTimeAdjusted: null,
    volumeVsFullDayAvg: null,
    volumeRatioNote: null,
  };
}

export function premarketVolumeReading(now = new Date()): VolumeRatioReading | null {
  if (detectMarketSession(now) !== "premarket") {
    return null;
  }
  return {
    volumeRatio: null,
    volumeRatioTimeAdjusted: null,
    volumeVsFullDayAvg: null,
    volumeRatioNote: PREMARKET_VOLUME_NOTE,
  };
}

async function volumeForEtf(
  etf: string,
  quote: YahooQuote | null,
  now: Date,
  warnings: string[],
): Promise<VolumeRatioReading> {
  const premarket = premarketVolumeReading(now);
  if (premarket) {
    return premarket;
  }
  const progress = regularSessionProgress(now);
  const chart = await fetchYahooChart(etf, "1mo", "5m");
  warnings.push(...chart.warnings);

  const baseline = intradayVolumeBaseline(chart.bars, now);
  let todayVolume = baseline.todayVolume ?? quote?.volume ?? null;
  let fullDayAverage = baseline.fullDayAverage;
  let fraction = progress.fallbackFraction;

  if (!progress.tooEarly && progress.minutesSinceOpen != null && progress.minutesSinceOpen < SESSION_MINUTES) {
    const profile = profileVolumeFraction(chart.bars, now, progress.minutesSinceOpen);
    if (profile != null && profile > 0) {
      fraction = profile;
    }
  }

  if (fullDayAverage == null) {
    const daily = await fetchYahooChart(etf, "1mo", "1d");
    warnings.push(...daily.warnings);
    const todayKey = getEasternDateKey(now);
    const prior = daily.bars.filter(
      (bar) => getEasternDateKey(new Date(bar.date)) !== todayKey,
    );
    const sample = prior.slice(-20);
    if (sample.length >= MIN_PROFILE_DAYS) {
      fullDayAverage = average(sample.map((bar) => bar.volume));
    }
    if (todayVolume == null) {
      todayVolume =
        daily.bars.find((bar) => getEasternDateKey(new Date(bar.date)) === todayKey)?.volume ??
        quote?.volume ??
        null;
    }
  }

  return buildVolumeRatio({
    todayVolume,
    fullDayAverage,
    expectedFraction: fraction,
    tooEarly: progress.tooEarly,
  });
}

/**
 * Today's S&P 500 sector ETF performance sorted by change %.
 */
export async function getSectorRotation(): Promise<SectorRotationResponse> {
  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    "sector-rotation:v2",
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const now = new Date();
      const warnings: string[] = [];
      const etfs = Object.keys(SECTOR_ETFS);
      const quoteResult = await fetchQuotes(etfs);
      warnings.push(...quoteResult.warnings);

      const rows = new Map<string, SectorRotationItem>();
      await mapWithConcurrency(etfs, 4, async (etf) => {
        const quote = quoteResult.quotes.get(etf) ?? null;
        const view = resolveSessionQuote(quote, now);
        try {
          const volume = await volumeForEtf(etf, quote, now, warnings);
          rows.set(etf, {
            name: SECTOR_ETFS[etf]!,
            etf,
            changePercent: view.changePercent,
            ...volume,
            bias: sectorBias(view.changePercent, volume.volumeRatio),
            usingPriorSession: view.usingPriorSession,
            ...(quote?.price == null && view.price == null
              ? { error: `Quote unavailable for ${etf}` }
              : {}),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`${etf}: ${message}`);
          rows.set(etf, {
            name: SECTOR_ETFS[etf]!,
            etf,
            changePercent: view.changePercent,
            ...emptyVolume(),
            bias: sectorBias(view.changePercent, null),
            usingPriorSession: view.usingPriorSession,
            error: message,
          });
        }
      });

      const sectors = etfs
        .map((etf) => rows.get(etf))
        .filter((sector): sector is SectorRotationItem => sector != null);
      const phase = quoteSession(detectMarketSession(now));
      const currentSectors = sectors.filter((sector) => !sector.usingPriorSession);
      const usingPriorSession = phase !== "closed" && currentSectors.length === 0;
      const themeInput = (usingPriorSession ? sectors : currentSectors).map((sector) => ({
        etf: sector.etf,
        name: sector.name,
        changePercent: sector.changePercent,
      }));
      const theme = buildRotationTheme(themeInput, usingPriorSession);
      sectors.sort(
        (left, right) =>
          (right.changePercent ?? -Infinity) - (left.changePercent ?? -Infinity),
      );

      const priorCount = sectors.filter((sector) => sector.usingPriorSession).length;
      if (!usingPriorSession && priorCount > 0) {
        warnings.push(
          `${priorCount} of ${sectors.length} sector ETFs use prior-session quotes`,
        );
      }

      const freshnessValues = etfs.map(
        (etf) => quoteResult.quotes.get(etf)?.dataFreshness,
      );
      const dataFreshness: DataFreshness = usingPriorSession
        ? "closed_session"
        : computeAggregateDataFreshness(freshnessValues);

      logger.info("[sector_rotation]", {
        session: phase,
        usingPriorSession,
        spread: theme.spread,
        defensiveAvg: theme.defensiveAvg,
        growthAvg: theme.growthAvg,
        cyclicalAvg: theme.cyclicalAvg,
      });

      return {
        source: [...quoteResult.quotes.values()].some((quote) => quote.source?.includes("Finnhub"))
          ? "Finnhub + Yahoo Finance"
          : "Yahoo Finance",
        warnings: [...new Set(warnings)],
        sectors,
        dataFreshness,
        sessionLabel: usingPriorSession ? "prior-session close" : phase,
        asOf: latestAsOf(
          etfs.map((etf) => resolveSessionQuote(quoteResult.quotes.get(etf), now).priceAsOf),
        ),
        usingPriorSession,
        ...theme,
      };
    },
    {
      ttlForValue: (value) =>
        value.usingPriorSession ? DEGRADED_CACHE_TTL_MS : CACHE_TTL.MARKET_DATA_MS,
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: data.source,
    dataFreshness: fromCache ? "cached" : data.dataFreshness,
    warnings: data.warnings,
    cached: fromCache,
    cachedAt,
    sectors: data.sectors,
    rotationTheme: data.rotationTheme,
    sessionLabel: data.sessionLabel,
    asOf: data.asOf,
    usingPriorSession: data.usingPriorSession,
    defensiveAvg: data.defensiveAvg,
    growthAvg: data.growthAvg,
    cyclicalAvg: data.cyclicalAvg,
    spread: data.spread,
  };
}
