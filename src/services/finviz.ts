import * as cheerio from "cheerio";
import { CACHE_TTL, getCached } from "./cache.js";
import { fetchText } from "./http.js";
import { parseNumber, parsePercent, parseVolume, signedChange } from "../utils/parseNumber.js";
import {
  emptyBreadth,
  emptyFutures,
  FUTURES_LABEL_MAP,
  type FinvizHomepageData,
  type HeadlineItem,
  type MarketBreadth,
  type MoverStock,
  type SnapshotStock,
} from "../types/market.js";
import { logger } from "../utils/logger.js";
import { enrichHeadline } from "../utils/newsAnalysis.js";
import { easternWallTimeToUtc, getEasternDateKey } from "../utils/marketSession.js";

const FINVIZ_HOME_URL = "https://finviz.com/";

function extractPercentFromLabel(text: string): number | null {
  const match = text.match(/([\d.]+)%/);
  return match ? parseNumber(match[1]) : null;
}

function parseBreadthSection(html: string): MarketBreadth {
  const breadth = emptyBreadth();
  const $ = cheerio.load(html);

  const statsBlocks = $(".market-stats");
  statsBlocks.each((_, element) => {
    const boxover = $(element).attr("data-boxover-html") ?? "";
    const leftText = $(element).find(".market-stats_labels_left p").eq(1).text();
    const rightText = $(element).find(".market-stats_labels_right p").eq(1).text();

    if (boxover.includes("Advancing / Declining")) {
      breadth.advancingPercent = extractPercentFromLabel(leftText);
      breadth.decliningPercent = extractPercentFromLabel(rightText);
    } else if (boxover.includes("New High / New Low")) {
      breadth.newHighPercent = extractPercentFromLabel(leftText);
      breadth.newLowPercent = extractPercentFromLabel(rightText);
    } else if (boxover.includes("Above SMA50")) {
      breadth.aboveSma50Percent = extractPercentFromLabel(leftText);
      breadth.belowSma50Percent = extractPercentFromLabel(rightText);
    } else if (boxover.includes("Above SMA200")) {
      breadth.aboveSma200Percent = extractPercentFromLabel(leftText);
      breadth.belowSma200Percent = extractPercentFromLabel(rightText);
    }
  });

  return breadth;
}

function parseFuturesTable(html: string): FinvizHomepageData["futures"] {
  const futures = emptyFutures();
  const $ = cheerio.load(html);

  $('[data-gtm-section="futures"] table tr').each((_, row) => {
    const cells = $(row).find("td");
    if (cells.length < 4) {
      return;
    }

    const label = $(cells[0]).text().trim().toLowerCase();
    const key = FUTURES_LABEL_MAP[label];
    if (!key) {
      return;
    }

    futures[key] = {
      last: parseNumber($(cells[1]).text()),
      change: signedChange($(cells[2]).text()),
      changePercent: parsePercent($(cells[3]).text()),
    };
  });

  // BTC is in forex/bonds section on Finviz homepage
  $('[data-gtm-section="forex_and_bonds"] table tr').each((_, row) => {
    const label = $(row).find("td").first().text().trim().toLowerCase();
    if (label !== "btc/usd") {
      return;
    }
    const cells = $(row).find("td");
    futures.bitcoin = {
      last: parseNumber($(cells[1]).text()),
      change: signedChange($(cells[2]).text()),
      changePercent: parsePercent($(cells[3]).text()),
    };
  });

  return futures;
}

function parseSignalRows(html: string, signalMatcher: (signal: string) => boolean): SnapshotStock[] {
  const $ = cheerio.load(html);
  const rows: SnapshotStock[] = [];

  $("#js-signals_1 tr, #js-signals_2 tr").each((_, row) => {
    const signal = $(row).find("td").last().text().trim();
    if (!signalMatcher(signal)) {
      return;
    }

    const symbol = $(row).find("a.tab-link").first().text().trim();
    if (!symbol) {
      return;
    }

    const cells = $(row).find("td");
    rows.push({
      symbol,
      name: $(row).attr("data-boxover-company") ?? undefined,
      price: parseNumber($(cells[1]).text()),
      changePercent: parsePercent($(cells[2]).text()),
      volume: parseVolume($(cells[3]).text()),
      signal,
    });
  });

  return rows;
}

function parseMajorNews(html: string): SnapshotStock[] {
  const $ = cheerio.load(html);
  const items: SnapshotStock[] = [];

  $('[data-gtm-section="major_news"] .hp_label-container').each((_, element) => {
    const symbol = $(element).find("a.tab-link").first().text().trim();
    const changeText = $(element).find(".hp_label").text().trim();
    if (!symbol) {
      return;
    }

    items.push({
      symbol,
      changePercent: parsePercent(changeText),
    });
  });

  return items;
}

function parseHeadlines(html: string): HeadlineItem[] {
  const $ = cheerio.load(html);
  const headlines: HeadlineItem[] = [];

  $('[data-gtm-section="headlines"] tr').each((_, row) => {
    const title = $(row).find("a.nn-tab-link").text().trim();
    if (!title) {
      return;
    }

    const enriched = enrichHeadline(title, {
      time: $(row).find(".nn-date").text().trim() || undefined,
      url: $(row).find("a.nn-tab-link").attr("href") ?? undefined,
      source: "Finviz",
    });

    headlines.push({
      title,
      headline: enriched.headline,
      impact: enriched.impact,
      sentiment: enriched.sentiment,
      time: enriched.time,
      url: enriched.url,
      source: enriched.source,
    });
  });

  return headlines;
}

function parseMarketSummary(html: string): {
  headline?: string;
  sentiment?: "positive" | "negative" | "neutral";
} {
  const match = html.match(
    /id="why-stock-moving-init-data"[^>]*>(\{.*?\})<\/script>/s,
  );
  if (!match) {
    return {};
  }

  try {
    const data = JSON.parse(match[1]) as {
      whyMoving?: { headline?: string; sentiment?: string };
    };
    const headline = data.whyMoving?.headline;
    const rawSentiment = data.whyMoving?.sentiment;
    const sentiment =
      rawSentiment === "bad"
        ? "negative"
        : rawSentiment === "good"
          ? "positive"
          : "neutral";

    return { headline, sentiment };
  } catch {
    return {};
  }
}

function parseHomepageHtml(html: string): FinvizHomepageData {
  const marketSummary = parseMarketSummary(html);

  return {
    futures: parseFuturesTable(html),
    breadth: parseBreadthSection(html),
    topGainers: parseSignalRows(html, (signal) =>
      signal.toLowerCase().includes("top gainers"),
    ),
    topLosers: parseSignalRows(html, (signal) =>
      signal.toLowerCase().includes("top losers"),
    ),
    newHighs: parseSignalRows(html, (signal) =>
      signal.toLowerCase().includes("new high"),
    ),
    unusualVolume: parseSignalRows(html, (signal) =>
      signal.toLowerCase().includes("unusual volume"),
    ),
    majorNews: parseMajorNews(html),
    headlines: parseHeadlines(html),
    marketSummaryHeadline: marketSummary.headline,
    marketSummarySentiment: marketSummary.sentiment,
  };
}

export async function fetchFinvizHomepage(): Promise<FinvizHomepageData> {
  return getCached("finviz:homepage", CACHE_TTL.MARKET_DATA_MS, async () => {
    const html = await fetchText(FINVIZ_HOME_URL);
    return parseHomepageHtml(html);
  });
}

interface FinvizEarningsItem {
  earningsDate: string;
  ticker: string;
  company: string;
}

interface FinvizEarningsApiResponse {
  items: FinvizEarningsItem[];
  page: number;
  pageSize: number;
  totalItemsCount: number;
  totalPages: number;
}

function mapEarningsTime(dateIso: string): "before_open" | "after_close" | "unknown" {
  const hour = Number.parseInt(dateIso.slice(11, 13), 10);
  if (Number.isNaN(hour)) {
    return "unknown";
  }
  if (hour < 12) {
    return "before_open";
  }
  if (hour >= 16) {
    return "after_close";
  }
  return "unknown";
}

function formatDateOnly(dateIso: string): string {
  return dateIso.slice(0, 10);
}

function addDays(base: Date, days: number): Date {
  const copy = new Date(base);
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

function formatDateParam(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export async function fetchFinvizEarnings(days: number): Promise<{
  earnings: Array<{
    date: string;
    time: "before_open" | "after_close" | "unknown";
    symbol: string;
    company: string;
  }>;
  warnings: string[];
}> {
  const cacheKey = `finviz:earnings:${days}`;
  return getCached(cacheKey, CACHE_TTL.MARKET_DATA_MS, async () => {
    const warnings: string[] = [];
    const earnings: Array<{
      date: string;
      time: "before_open" | "after_close" | "unknown";
      symbol: string;
      company: string;
    }> = [];

    const today = new Date();
    const endDate = addDays(today, days);
    const seen = new Set<string>();

    for (let offset = 0; offset <= days; offset += 1) {
      const dateFrom = formatDateParam(addDays(today, offset));
      let page = 1;
      let totalPages = 1;

      while (page <= totalPages) {
        const url = `https://finviz.com/api/calendar/earnings?dateFrom=${dateFrom}&page=${page}&sort=earningsDate`;
        try {
          const response = await fetchText(url, {
            headers: { Accept: "application/json" },
          });
          const data = JSON.parse(response) as FinvizEarningsApiResponse;
          totalPages = Math.max(data.totalPages, 1);

          for (const item of data.items) {
            const date = formatDateOnly(item.earningsDate);
            if (date > formatDateParam(endDate)) {
              continue;
            }
            const dedupeKey = `${item.ticker}:${date}`;
            if (seen.has(dedupeKey)) {
              continue;
            }
            seen.add(dedupeKey);
            earnings.push({
              date,
              time: mapEarningsTime(item.earningsDate),
              symbol: item.ticker,
              company: item.company,
            });
          }
        } catch (error) {
          warnings.push(`Finviz earnings fetch failed for ${dateFrom}: ${String(error)}`);
          logger.warn("Finviz earnings page failed", { dateFrom, page, error });
          break;
        }

        page += 1;
      }
    }

    earnings.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
    return { earnings, warnings };
  });
}

const SCREENER_SIGNALS = {
  leaders: "ta_topgainers",
  laggards: "ta_toplosers",
  mostActive: "ta_mostactive",
} as const;

/** Overview screener rows: ticker, price, change, and volume. */
export function parseFinvizScreenerHtml(html: string): MoverStock[] {
  const $ = cheerio.load(html);
  const rows: MoverStock[] = [];

  $(".fv-table_row").each((_, row) => {
    const tickerCell = $(row).find('[data-column-id="ticker"]');
    const symbol = (tickerCell.attr("data-ticker") || $(row).attr("data-row-key") || "")
      .trim()
      .toUpperCase();
    if (!symbol || !/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) {
      return;
    }
    const company = $(row).find('[data-column-id="company"]').text().replace(/\s+/g, " ").trim();
    rows.push({
      symbol,
      name: company,
      price: parseNumber($(row).find('[data-column-id="price"]').text()),
      change: null,
      changePercent: parsePercent($(row).find('[data-column-id="change"]').text()),
      volume: parseVolume($(row).find('[data-column-id="volume"]').text()),
    });
  });

  return rows;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

export interface FinvizQuoteFacts {
  atrPercent: number | null;
  articles: Array<{ headline: string; publishedAt: string }>;
  /** Today's share volume from the quote page. */
  volume: number | null;
  averageVolume: number | null;
  /** ISO date when the snapshot names an IPO, otherwise null. */
  ipoDate: string | null;
  fiveDayReturn: number | null;
  twentyDayReturn: number | null;
  priceVsMa20: number | null;
}

function parseIpoDate(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || text === "-" || text.toLowerCase() === "n/a") {
    return null;
  }
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    return `${iso[1]}-${iso[2]}-${iso[3]}`;
  }
  const named = text.match(/^([A-Za-z]{3})\s+(\d{1,2}),?\s+(\d{4})/);
  if (!named) {
    return null;
  }
  const month = MONTHS[named[1]!.toLowerCase()];
  if (!month) {
    return null;
  }
  return `${named[3]}-${String(month).padStart(2, "0")}-${String(Number(named[2])).padStart(2, "0")}`;
}

function snapshotValue($: cheerio.CheerioAPI, label: string): string | null {
  let value: string | null = null;
  $(".snapshot-td-label").each((_, element) => {
    if (value != null || $(element).text().trim() !== label) {
      return;
    }
    value = $(element).closest("td").next("td").text().replace(/\s+/g, " ").trim();
  });
  return value;
}

function finvizNewsTimestamp(stamp: string, today: string, carriedDate: string): {
  publishedAt: string | null;
  dateKey: string;
} {
  const text = stamp.replace(/\s+/g, " ").trim();
  let dateKey = carriedDate;
  const dated = text.match(/([A-Za-z]{3})-(\d{2})-(\d{2})/);
  if (dated) {
    const month = MONTHS[dated[1]!.toLowerCase()];
    if (month) {
      dateKey = `${2000 + Number(dated[3])}-${String(month).padStart(2, "0")}-${dated[2]}`;
    }
  } else if (/today/i.test(text)) {
    dateKey = today;
  }

  const clock = text.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!clock) {
    return { publishedAt: null, dateKey };
  }
  let hour = Number(clock[1]) % 12;
  if (clock[3]!.toUpperCase() === "PM") {
    hour += 12;
  }
  const published = easternWallTimeToUtc(dateKey, hour, Number(clock[2]));
  return { publishedAt: published.toISOString(), dateKey };
}

/** ATR(14) as a percent of price, plus the quote page's real headlines. */
export function parseFinvizQuoteFacts(html: string, now = new Date()): FinvizQuoteFacts {
  const $ = cheerio.load(html);
  const price = parseNumber(snapshotValue($, "Price"));
  const atr = parseNumber(snapshotValue($, "ATR (14)"));
  const atrPercent = price != null && price > 0 && atr != null && atr > 0 ? (atr / price) * 100 : null;
  const volume = parseVolume(snapshotValue($, "Volume"));
  const averageVolume = parseVolume(snapshotValue($, "Avg Volume"));
  const ipoDate = parseIpoDate(snapshotValue($, "IPO"));
  const fiveDayReturn = parsePercent(snapshotValue($, "Perf Week"));
  const twentyDayReturn = parsePercent(snapshotValue($, "Perf Month"));
  const sma20 = parseNumber(snapshotValue($, "SMA20"));
  const priceVsMa20 =
    price != null && sma20 != null && sma20 > 0
      ? Number((((price - sma20) / sma20) * 100).toFixed(2))
      : null;

  const articles: FinvizQuoteFacts["articles"] = [];
  const today = getEasternDateKey(now);
  let carriedDate = today;
  $("table.news-table tr").each((_, row) => {
    if (articles.length >= 5) {
      return;
    }
    const headline = $(row).find("a.tab-link-news").first().text().replace(/\s+/g, " ").trim();
    if (!headline) {
      return;
    }
    const stamp = $(row).find("td").first().text();
    const parsed = finvizNewsTimestamp(stamp, today, carriedDate);
    carriedDate = parsed.dateKey;
    if (!parsed.publishedAt) {
      return;
    }
    articles.push({ headline, publishedAt: parsed.publishedAt });
  });

  return {
    atrPercent,
    articles,
    volume,
    averageVolume,
    ipoDate,
    fiveDayReturn,
    twentyDayReturn,
    priceVsMa20,
  };
}

export async function fetchFinvizQuoteFacts(symbol: string): Promise<FinvizQuoteFacts | null> {
  try {
    const html = await fetchText(
      `https://finviz.com/quote.ashx?t=${encodeURIComponent(symbol)}`,
      undefined,
      4_000,
    );
    return parseFinvizQuoteFacts(html);
  } catch (error) {
    logger.warn("Finviz quote facts failed", { symbol, error: String(error) });
    return null;
  }
}

export async function fetchFinvizScreenerLists(): Promise<{
  leaders: MoverStock[];
  laggards: MoverStock[];
  mostActive: MoverStock[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const lists: Record<keyof typeof SCREENER_SIGNALS, MoverStock[]> = {
    leaders: [],
    laggards: [],
    mostActive: [],
  };

  await Promise.all(
    (Object.entries(SCREENER_SIGNALS) as Array<[keyof typeof SCREENER_SIGNALS, string]>).map(
      async ([key, signal]) => {
        try {
          const html = await fetchText(
            `https://finviz.com/screener.ashx?v=111&s=${signal}`,
            undefined,
            8_000,
          );
          lists[key] = parseFinvizScreenerHtml(html);
        } catch (error) {
          warnings.push(
            `Finviz screener ${signal} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    ),
  );

  return { ...lists, warnings };
}

export async function safeFetchFinvizHomepage(): Promise<{
  data: FinvizHomepageData | null;
  warning?: string;
}> {
  try {
    const data = await fetchFinvizHomepage();
    return { data };
  } catch (error) {
    return {
      data: null,
      warning: `Finviz unavailable: ${String(error)}`,
    };
  }
}
