import * as cheerio from "cheerio";
import { CACHE_TTL, getCached } from "./cache.js";
import { USER_AGENT } from "./http.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import type { MoverStock } from "../types/market.js";
import { logger } from "../utils/logger.js";

const PREMARKET_URL = "https://www.marketwatch.com/tools/screener/premarket";

const MARKETWATCH_HEADERS: Record<string, string> = {
  "User-Agent": USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.google.com/",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "cross-site",
};

function isMarketWatchEnabled(): boolean {
  return process.env.MARKETWATCH_ENABLED !== "false";
}

async function fetchMarketWatchHtml(url: string): Promise<{
  status: number;
  html: string;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const started = Date.now();

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: MARKETWATCH_HEADERS,
    });
    const html = await response.text();
    logger.info("[upstream]", {
      url,
      status: response.status,
      durationMs: Date.now() - started,
      ok: response.ok,
    });
    return { status: response.status, html };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    logger.warn("[upstream]", {
      url,
      durationMs: Date.now() - started,
      ok: false,
      timeout: timedOut,
      error: timedOut ? "timeout after 15000ms" : String(error),
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

const MIN_PREMARKET_ROWS = 5;
const MIN_PREMARKET_VOLUME = 5_000;
const MIN_PREMARKET_PRICE = 2;
const EXTREME_MOVE_PERCENT = 100;
const EXTREME_MOVE_VOLUME = 100_000;

type PremarketSection = "leaders" | "laggards" | "mostActive";

const SECTION_TITLES: Record<PremarketSection, string[]> = {
  leaders: ["leaders", "top gainers", "gainers"],
  laggards: ["laggards", "top losers", "losers"],
  mostActive: ["most active", "most actives"],
};

export interface PremarketSectionSets {
  leaders: MoverStock[];
  laggards: MoverStock[];
  mostActive: MoverStock[];
}

function cellText(
  $: cheerio.CheerioAPI,
  cell: Parameters<cheerio.CheerioAPI>[0],
): string {
  const clone = $(cell).clone();
  clone.find("style, script").remove();
  return clone.text().replace(/\s+/g, " ").trim();
}

function sectionForHeading(title: string): PremarketSection | null {
  const normalized = title.replace(/\s+/g, " ").trim().toLowerCase();
  for (const [section, titles] of Object.entries(SECTION_TITLES) as Array<
    [PremarketSection, string[]]
  >) {
    if (titles.some((candidate) => normalized === candidate || normalized.startsWith(`${candidate} `))) {
      return section;
    }
  }
  return null;
}

function headingForTable(
  $: cheerio.CheerioAPI,
  table: Parameters<cheerio.CheerioAPI>[0],
): string {
  let cursor = $(table);
  for (let depth = 0; depth < 8 && cursor.length > 0; depth += 1) {
    let previous = cursor.prev();
    while (previous.length > 0) {
      const nested = previous.find("h1, h2, h3, h4").last();
      if (nested.length > 0) {
        return nested.text().replace(/\s+/g, " ").trim();
      }
      const tag = previous.prop("tagName") ?? "";
      if (/^H[1-4]$/.test(tag)) {
        return previous.text().replace(/\s+/g, " ").trim();
      }
      previous = previous.prev();
    }
    cursor = cursor.parent();
  }
  return "";
}

function roundVolume(volume: number | null): number | null {
  return volume == null ? null : Math.round(volume);
}

function headerIndex(headers: string[], matches: (header: string) => boolean): number {
  return headers.findIndex(matches);
}

function parseSectionTable(
  $: cheerio.CheerioAPI,
  table: Parameters<cheerio.CheerioAPI>[0],
  section: PremarketSection,
): MoverStock[] {
  const headerNodes = $(table).find("thead th");
  const headers = (headerNodes.length > 0 ? headerNodes : $(table).find("tr").first().find("th"))
    .toArray()
    .map((cell) => cellText($, cell).toLowerCase());
  const symbolIdx = headerIndex(headers, (header) => header === "symbol" || header === "ticker");
  const nameIdx = headerIndex(headers, (header) => header.includes("company") || header === "name");
  const priceIdx = headerIndex(headers, (header) => header === "price" || header === "last");
  const volumeIdx = headerIndex(headers, (header) => header.includes("volume") || header === "vol");
  const percentIdx = headerIndex(
    headers,
    (header) => header.includes("%") || header.includes("percent"),
  );
  const changeIdx = headerIndex(
    headers,
    (header) =>
      (header === "chg" || header === "change" || header === "net change") &&
      !header.includes("%"),
  );

  if (priceIdx < 0 || percentIdx < 0 || symbolIdx < 0) {
    logger.warn("[premarket] section headers missing expected columns", {
      section,
      headers,
    });
    return [];
  }

  const movers: MoverStock[] = [];
  $(table)
    .find("tbody tr")
    .each((_, row) => {
      const rowHeader = $(row).find("th").first();
      const cells = $(row)
        .find("td")
        .toArray()
        .map((cell) => cellText($, cell));
      const values = rowHeader.length > 0 ? [cellText($, rowHeader), ...cells] : cells;
      const symbol = (values[symbolIdx] ?? "").split(/\s+/)[0]?.trim().toUpperCase() ?? "";
      if (!symbol || symbol.length > 6) {
        return;
      }
      movers.push({
        symbol,
        name: (nameIdx >= 0 ? values[nameIdx] : symbol) || symbol,
        price: parseNumber(values[priceIdx]),
        change: changeIdx >= 0 ? signedChange(values[changeIdx]) : null,
        changePercent: parsePercent(values[percentIdx]),
        volume: volumeIdx >= 0 ? roundVolume(parseVolume(values[volumeIdx])) : null,
      });
    });

  const sampleRow = $(table).find("tbody tr").first();
  const sampleCells = sampleRow
    .find("td")
    .toArray()
    .map((cell) => cellText($, cell));
  logger.info("[premarket] section columns", {
    section,
    headers,
    fields: {
      symbol: headers[symbolIdx],
      name: nameIdx >= 0 ? headers[nameIdx] : null,
      price: headers[priceIdx],
      volume: volumeIdx >= 0 ? headers[volumeIdx] : null,
      change: changeIdx >= 0 ? headers[changeIdx] : null,
      changePercent: headers[percentIdx],
    },
    firstRow: sampleCells,
    parsed: movers[0] ?? null,
  });

  return movers;
}

export function parseMarketWatchPremarketHtml(html: string): PremarketSectionSets {
  const $ = cheerio.load(html);
  const sections: PremarketSectionSets = {
    leaders: [],
    laggards: [],
    mostActive: [],
  };

  $("table").each((_, table) => {
    const section = sectionForHeading(headingForTable($, table));
    if (!section) {
      return;
    }
    sections[section].push(...parseSectionTable($, table, section));
  });

  return sections;
}

function symbolKey(rows: MoverStock[]): string {
  return rows.map((row) => row.symbol.toUpperCase()).join(",");
}

function pricedRows(rows: MoverStock[]): MoverStock[] {
  return rows.filter((row) => row.price != null && row.changePercent != null);
}

export function premarketSourceIsValid(sections: PremarketSectionSets): boolean {
  const leaders = pricedRows(sections.leaders).filter((row) => (row.changePercent ?? 0) > 0);
  const laggards = pricedRows(sections.laggards).filter((row) => (row.changePercent ?? 0) < 0);
  const mostActive = pricedRows(sections.mostActive);
  if (
    leaders.length < MIN_PREMARKET_ROWS ||
    laggards.length < MIN_PREMARKET_ROWS ||
    mostActive.length < MIN_PREMARKET_ROWS
  ) {
    return false;
  }
  const leaderKey = symbolKey(leaders);
  const laggardKey = symbolKey(laggards);
  const activeKey = symbolKey(mostActive);
  return leaderKey !== laggardKey && leaderKey !== activeKey && laggardKey !== activeKey;
}

const THIN_DOLLAR_VOLUME = 250_000;

export interface PremarketDropReasons {
  price: number;
  volume: number;
  extremeMove: number;
}

function dropReason(row: MoverStock): keyof PremarketDropReasons | null {
  if (row.price == null || row.price < MIN_PREMARKET_PRICE) {
    return "price";
  }
  const volume = row.volume ?? 0;
  if (volume < MIN_PREMARKET_VOLUME) {
    return "volume";
  }
  if (
    row.changePercent != null &&
    Math.abs(row.changePercent) > EXTREME_MOVE_PERCENT &&
    volume <= EXTREME_MOVE_VOLUME
  ) {
    return "extremeMove";
  }
  return null;
}

function withLiquidityFlag(row: MoverStock): MoverStock {
  const dollar =
    row.price != null && row.volume != null ? row.price * row.volume : null;
  return {
    ...row,
    avgDailyVolume: row.avgDailyVolume ?? null,
    thinLiquidity:
      (row.price != null && row.price < MIN_PREMARKET_PRICE) ||
      (dollar != null && dollar < THIN_DOLLAR_VOLUME),
  };
}

export function applyPremarketFilters(
  sections: PremarketSectionSets,
  limit: number,
): PremarketSectionSets & { dropped: number; dropReasons: PremarketDropReasons } {
  const dropReasons: PremarketDropReasons = { price: 0, volume: 0, extremeMove: 0 };
  const keep = (row: MoverStock): boolean => {
    const reason = dropReason(row);
    if (reason) {
      dropReasons[reason] += 1;
      return false;
    }
    return true;
  };

  const leaders = sections.leaders
    .filter((row) => keep(row) && (row.changePercent ?? 0) > 0)
    .sort((a, b) => (b.changePercent ?? 0) - (a.changePercent ?? 0))
    .slice(0, limit)
    .map(withLiquidityFlag);
  const laggards = sections.laggards
    .filter((row) => keep(row) && (row.changePercent ?? 0) < 0)
    .sort((a, b) => (a.changePercent ?? 0) - (b.changePercent ?? 0))
    .slice(0, limit)
    .map(withLiquidityFlag);
  const mostActive = sections.mostActive
    .filter((row) => keep(row))
    .sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0))
    .slice(0, limit)
    .map(withLiquidityFlag);

  return {
    leaders,
    laggards,
    mostActive,
    dropped: dropReasons.price + dropReasons.volume + dropReasons.extremeMove,
    dropReasons,
  };
}

function isBlockedResponse(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    lower.includes("captcha-delivery.com") ||
    lower.includes("please enable js") ||
    lower.includes("geo.captcha") ||
    html.length < 2_000
  );
}

export async function fetchMarketWatchPremarket(limit: number): Promise<{
  leaders: MoverStock[];
  laggards: MoverStock[];
  mostActive: MoverStock[];
  warning?: string;
}> {
  if (!isMarketWatchEnabled()) {
    return { leaders: [], laggards: [], mostActive: [] };
  }

  return getCached(`marketwatch:premarket:v2:${limit}`, CACHE_TTL.MARKET_DATA_MS, async () => {
    try {
      const { status, html } = await fetchMarketWatchHtml(PREMARKET_URL);

      if (status === 401 || status === 403) {
        return {
          leaders: [],
          laggards: [],
          mostActive: [],
          warning:
            "MarketWatch blocks automated/cloud requests (HTTP 401). Fallback sources will be used.",
        };
      }

      if (!status.toString().startsWith("2")) {
        return {
          leaders: [],
          laggards: [],
          mostActive: [],
          warning: `MarketWatch returned HTTP ${status}`,
        };
      }

      if (isBlockedResponse(html)) {
        return {
          leaders: [],
          laggards: [],
          mostActive: [],
          warning:
            "MarketWatch returned a bot-protection page (captcha/JS wall). Fallback sources will be used.",
        };
      }

      const parsed = parseMarketWatchPremarketHtml(html);
      const leaders = parsed.leaders;
      const laggards = parsed.laggards;
      const mostActive = parsed.mostActive;

      if (leaders.length === 0 && laggards.length === 0 && mostActive.length === 0) {
        return {
          leaders: [],
          laggards: [],
          mostActive: [],
          warning: "MarketWatch premarket tables could not be parsed",
        };
      }

      return { leaders, laggards, mostActive };
    } catch (error) {
      logger.warn("MarketWatch premarket fetch failed", { error });
      return {
        leaders: [],
        laggards: [],
        mostActive: [],
        warning: `MarketWatch unavailable: ${String(error)}`,
      };
    }
  });
}

export function finvizMoversToPremarket(
  gainers: MoverStock[],
  losers: MoverStock[],
  active: MoverStock[],
  limit: number,
): {
  leaders: MoverStock[];
  laggards: MoverStock[];
  mostActive: MoverStock[];
} {
  return {
    leaders: gainers.slice(0, limit),
    laggards: losers.slice(0, limit),
    mostActive: active.slice(0, limit),
  };
}

export function snapshotToMover(stock: {
  symbol: string;
  name?: string;
  price?: number | null;
  changePercent?: number | null;
  volume?: number | null;
}): MoverStock {
  const changePercent = stock.changePercent ?? null;
  const price = stock.price ?? null;
  let change: number | null = null;
  if (price != null && changePercent != null && changePercent !== -100) {
    const previousClose = price / (1 + changePercent / 100);
    change = Number((price - previousClose).toFixed(4));
  }

  return {
    symbol: stock.symbol,
    name: stock.name ?? stock.symbol,
    price,
    volume: stock.volume ?? null,
    change,
    changePercent,
  };
}
