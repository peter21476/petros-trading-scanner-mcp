import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { FetchError, fetchJson, safeFetchJson } from "./http.js";
import {
  fetchRedditOAuthMentions,
  fetchRedditOAuthNewPosts,
  isRedditOAuthEnabled,
} from "./redditOAuth.js";
import { logger } from "../utils/logger.js";
import {
  cleanStocktwitsPosts,
  coverageHours,
  emptyBotReasons,
  labelSocialText,
  mentionEngagement,
  templateAuthorIds,
  type BotReasonCounts,
  type RawStocktwitsPost,
} from "../utils/socialSentiment.js";
import type {
  RedditSocialMention,
  SocialConfidence,
  SocialMention,
  SocialOverallSentiment,
  SocialSentimentLabel,
  SocialSentimentResponse,
  SocialSentimentSource,
  SocialSentimentSummary,
  StocktwitsSocialMention,
  SymbolSocialSentiment,
  TwitterSocialMention,
} from "../types/marketResearch.js";

const REDDIT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const REDDIT_HOSTS = ["https://www.reddit.com", "https://old.reddit.com"] as const;
const STOCKTWITS_USER_AGENT = "Mozilla/5.0";
const REDDIT_SUBREDDITS = ["wallstreetbets", "investing", "stocks", "options"] as const;
const MENTIONS_RETURN_CAP = 30;
const STOCKTWITS_FETCH_CAP = 300;
const STOCKTWITS_PAGE_CAP = 12;
const TAGGED_NOTE = "Too few tagged posts to read as a ratio.";

interface RedditPostData {
  title?: string;
  selftext?: string;
  score?: number;
  upvote_ratio?: number;
  num_comments?: number;
  permalink?: string;
  created_utc?: number;
}

interface RedditSearchResponse {
  data?: {
    children?: Array<{ data?: RedditPostData }>;
  };
}

interface StocktwitsMessage {
  id?: number;
  body?: string;
  created_at?: string;
  likes?: { total?: number };
  user?: { id?: number; username?: string; join_date?: string };
  entities?: {
    sentiment?: { basic?: string } | null;
  };
  symbols?: Array<{ symbol?: string }>;
}

interface StocktwitsResponse {
  cursor?: { more?: boolean; max?: number };
  messages?: StocktwitsMessage[];
}

interface ApifyTweet {
  text?: string;
  likeCount?: number;
  retweetCount?: number;
  createdAt?: string;
}

function isAfterCutoff(isoOrUnix: string | number, cutoffMs: number): boolean {
  const createdMs =
    typeof isoOrUnix === "number" ? isoOrUnix * 1000 : Date.parse(isoOrUnix);
  return Number.isFinite(createdMs) && createdMs >= cutoffMs;
}

function parseStocktwitsDate(value: string): number {
  const parsed = Date.parse(value.endsWith("Z") ? value : `${value}Z`);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface SocialSummaryMeta {
  fetchedCount: number;
  duplicatesRemoved: number;
  offTopicRemoved: number;
  botRemoved: number;
  botReasons?: BotReasonCounts;
  distinctAuthors?: number;
  requestedLookbackHours: number;
  coverageHours: number;
  truncated?: boolean;
}

function confidenceFor(count: number): SocialConfidence {
  if (count >= 40) {
    return "high";
  }
  if (count >= 15) {
    return "medium";
  }
  return "low";
}

function coverageConfidence(coverage: number, requested: number | undefined): SocialConfidence {
  if (requested == null || requested <= 0) {
    return "high";
  }
  if (coverage >= requested * 0.75) {
    return "high";
  }
  if (coverage >= requested * 0.25) {
    return "medium";
  }
  return "low";
}

function lowerConfidence(left: SocialConfidence, right: SocialConfidence): SocialConfidence {
  const rank: Record<SocialConfidence, number> = { low: 0, medium: 1, high: 2 };
  return rank[left] <= rank[right] ? left : right;
}

function countsInStats(mention: SocialMention): boolean {
  return mention.countedInStats !== false;
}

function percent(count: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Number(((count / total) * 100).toFixed(1));
}

function likesOf(mention: SocialMention): number {
  return "likes" in mention ? mention.likes : 0;
}

/**
 * Aggregate mention stats for one symbol. `mentions` must already be the
 * cleaned set; the returned array is capped separately.
 */
export function computeSocialSummary(
  symbol: string,
  mentions: SocialMention[],
  meta?: SocialSummaryMeta,
): SocialSentimentSummary {
  const cleanedPosts = mentions.length;
  const voting = mentions.filter(countsInStats);
  const coverage = meta?.coverageHours ?? 0;
  const confidence = lowerConfidence(
    confidenceFor(cleanedPosts),
    coverageConfidence(coverage, meta?.requestedLookbackHours),
  );
  const taggedConfidence = confidenceFor(0);
  const base = {
    symbol,
    totalMentions: cleanedPosts,
    fetchedCount: meta?.fetchedCount ?? cleanedPosts,
    cleanedPosts,
    duplicatesRemoved: meta?.duplicatesRemoved ?? 0,
    offTopicRemoved: meta?.offTopicRemoved ?? 0,
    botRemoved: meta?.botRemoved ?? 0,
    botReasons: meta?.botReasons ?? emptyBotReasons(),
    distinctAuthors: meta?.distinctAuthors ?? 0,
    requestedLookbackHours: meta?.requestedLookbackHours,
    coverageHours: coverage,
    coverageNote: meta?.truncated
      ? `Based on the most recent ${Math.round(coverage * 60)} minutes only.`
      : null,
    confidence,
    taggedConfidence,
    taggedNote: TAGGED_NOTE,
  };

  if (voting.length === 0) {
    return {
      ...base,
      bullishPct: 0,
      bearishPct: 0,
      neutralPct: 0,
      taggedCount: 0,
      taggedBullishPct: null,
      taggedBearishPct: null,
      overallSentiment: "insufficient data",
      engagementScore: 0,
      wsbMentions: 0,
      buzzLevel: "low",
      topPost: null,
    };
  }

  const bullish = voting.filter((mention) => mention.sentiment === "bullish").length;
  const bearish = voting.filter((mention) => mention.sentiment === "bearish").length;
  const neutral = voting.filter((mention) => mention.sentiment === "neutral").length;
  const tagged = voting.filter((mention) => mention.sentimentSource === "user_tag");
  const taggedBullish = tagged.filter((mention) => mention.sentiment === "bullish").length;
  const taggedBearish = tagged.filter((mention) => mention.sentiment === "bearish").length;
  const taggedLevel = confidenceFor(tagged.length);

  let overallSentiment: SocialOverallSentiment = "neutral";
  if (confidence === "low") {
    overallSentiment = "insufficient data";
  } else {
    const bullPct = percent(bullish, voting.length);
    const bearPct = percent(bearish, voting.length);
    if (bullPct > 55) {
      overallSentiment = "bullish";
    } else if (bearPct > 55) {
      overallSentiment = "bearish";
    }
  }

  const newestFirst = [...mentions].sort(
    (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
  );
  let topPost: SocialMention | null = null;
  for (const mention of newestFirst) {
    if (!topPost || likesOf(mention) > likesOf(topPost)) {
      topPost = mention;
    }
  }

  return {
    ...base,
    bullishPct: percent(bullish, voting.length),
    bearishPct: percent(bearish, voting.length),
    neutralPct: percent(neutral, voting.length),
    taggedCount: tagged.length,
    taggedBullishPct: tagged.length === 0 ? null : percent(taggedBullish, tagged.length),
    taggedBearishPct: tagged.length === 0 ? null : percent(taggedBearish, tagged.length),
    taggedConfidence: taggedLevel,
    taggedNote: taggedLevel === "low" ? TAGGED_NOTE : null,
    overallSentiment,
    engagementScore: mentions.reduce((sum, mention) => sum + mentionEngagement(mention), 0),
    wsbMentions: mentions.filter(
      (mention) => mention.source === "reddit" && mention.subreddit === "wallstreetbets",
    ).length,
    buzzLevel: cleanedPosts > 20 ? "high" : cleanedPosts > 5 ? "medium" : "low",
    topPost,
  };
}

async function fetchRedditMentions(
  symbol: string,
  cutoffMs: number,
): Promise<{ mentions: RedditSocialMention[]; warnings: string[] }> {
  const warnings: string[] = [];

  // Preferred: Reddit OAuth API (oauth.reddit.com) when credentials are configured
  if (isRedditOAuthEnabled()) {
    const oauthSearch = await fetchRedditOAuthMentions(
      symbol,
      REDDIT_SUBREDDITS,
      cutoffMs,
    );
    warnings.push(...oauthSearch.warnings);

    if (oauthSearch.mentions.length > 0) {
      return { mentions: oauthSearch.mentions, warnings };
    }

    const oauthNew = await fetchRedditOAuthNewPosts(
      symbol,
      REDDIT_SUBREDDITS,
      cutoffMs,
    );
    warnings.push(...oauthNew.warnings);
    if (oauthNew.mentions.length > 0) {
      return { mentions: oauthNew.mentions, warnings };
    }
  }

  // Fallback: unauthenticated public JSON (often blocked with HTTP 403 from cloud IPs)
  const mentions: RedditSocialMention[] = [];
  let anySuccess = false;

  for (const subreddit of REDDIT_SUBREDDITS) {
    let subredditPosts: RedditSocialMention[] = [];

    for (const host of REDDIT_HOSTS) {
      const url = `${host}/r/${subreddit}/search.json?q=${encodeURIComponent(symbol)}&sort=new&limit=25&t=day`;
      try {
        const data = await safeFetchJson<RedditSearchResponse>(url, {
          headers: {
            "User-Agent": REDDIT_USER_AGENT,
            Accept: "application/json",
          },
        });
        if (!data?.data?.children) {
          continue;
        }
        anySuccess = true;

        for (const post of data.data.children) {
          const p = post.data;
          if (!p?.created_utc || !p.title) {
            continue;
          }
          if (!isAfterCutoff(p.created_utc, cutoffMs)) {
            continue;
          }

          const text = `${p.title} ${(p.selftext ?? "").slice(0, 500)}`;
          const label = labelSocialText(text);
          subredditPosts.push({
            source: "reddit",
            subreddit,
            title: p.title.slice(0, 200),
            score: p.score ?? 0,
            upvoteRatio: p.upvote_ratio ?? 0,
            numComments: p.num_comments ?? 0,
            url: `https://reddit.com${p.permalink ?? ""}`,
            createdAt: new Date(p.created_utc * 1000).toISOString(),
            sentiment: label.sentiment,
            sentimentSource: label.sentimentSource,
            countedInStats: true,
          });
        }
        break;
      } catch (error) {
        logger.debug("[social_sentiment] Reddit public JSON failed", {
          symbol,
          subreddit,
          host,
          error: String(error),
        });
      }
    }

    mentions.push(...subredditPosts);
  }

  if (!anySuccess && !isRedditOAuthEnabled()) {
    warnings.push(
      "Reddit blocked (HTTP 403). Set REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET for OAuth API access.",
    );
  } else if (!anySuccess && isRedditOAuthEnabled()) {
    warnings.push(`No Reddit mentions found for ${symbol} in lookback window`);
  }

  return { mentions, warnings };
}

function parseJoinDate(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value.includes("T") ? value : `${value}T00:00:00Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchStocktwitsMessages(
  symbol: string,
  cutoffMs: number,
): Promise<{ messages: RawStocktwitsPost[]; warning: string | null; truncated: boolean }> {
  const messages: RawStocktwitsPost[] = [];
  let maxId: number | undefined;
  let warning: string | null = null;
  let pages = 0;
  let stop: "covered" | "exhausted" | "error" | "cap" | null = null;

  while (pages < STOCKTWITS_PAGE_CAP && messages.length < STOCKTWITS_FETCH_CAP) {
    pages += 1;
    const url = new URL(
      `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`,
    );
    if (maxId != null) {
      url.searchParams.set("max", String(maxId));
    }

    let data: StocktwitsResponse;
    try {
      data = await fetchJson<StocktwitsResponse>(
        url.toString(),
        { headers: { "User-Agent": STOCKTWITS_USER_AGENT, Accept: "application/json" } },
        10_000,
      );
    } catch (error) {
      if (error instanceof FetchError && error.status === 429) {
        warning = `StockTwits rate limited (HTTP 429) for ${symbol}; returning the posts already fetched.`;
      } else {
        warning = `StockTwits fetch failed for ${symbol}: ${error instanceof Error ? error.message : String(error)}`;
        logger.debug("[social_sentiment] StockTwits fetch failed", {
          symbol,
          error: String(error),
        });
      }
      stop = "error";
      break;
    }

    const batch = data.messages ?? [];
    if (batch.length === 0) {
      stop = "exhausted";
      break;
    }

    for (const msg of batch) {
      if (messages.length >= STOCKTWITS_FETCH_CAP) {
        break;
      }
      if (!msg.body || !msg.created_at) {
        continue;
      }
      messages.push({
        body: msg.body,
        createdMs: parseStocktwitsDate(msg.created_at),
        likes: msg.likes?.total ?? 0,
        username: msg.user?.username ?? "",
        userId: msg.user?.id != null ? String(msg.user.id) : msg.user?.username ?? "",
        joinedAtMs: parseJoinDate(msg.user?.join_date),
        userTag: msg.entities?.sentiment?.basic ?? null,
        symbols: (msg.symbols ?? [])
          .map((item) => item.symbol ?? "")
          .filter((item) => item.length > 0),
      });
    }

    const oldest = batch[batch.length - 1];
    const oldestMs = oldest?.created_at ? parseStocktwitsDate(oldest.created_at) : 0;
    if (oldestMs > 0 && oldestMs < cutoffMs) {
      stop = "covered";
      break;
    }
    if (!data.cursor?.more || data.cursor.max == null) {
      stop = "exhausted";
      break;
    }
    if (maxId != null && data.cursor.max >= maxId) {
      stop = "exhausted";
      break;
    }
    maxId = data.cursor.max;
  }

  if (stop == null) {
    stop = "cap";
  }
  const truncated = stop === "cap";
  if (truncated) {
    warning = `StockTwits fetched ${messages.length} messages for ${symbol} before the ${Math.round((Date.now() - cutoffMs) / 3_600_000)}-hour lookback was covered.`;
  }

  return {
    messages: messages.filter((message) => message.createdMs >= cutoffMs),
    warning,
    truncated,
  };
}

async function fetchTwitterMentions(
  symbol: string,
  cutoffMs: number,
): Promise<{ mentions: TwitterSocialMention[]; warning: string | null }> {
  const token = process.env.APIFY_TOKEN?.trim();
  if (!token) {
    return { mentions: [], warning: null };
  }

  const url = `https://api.apify.com/v2/acts/apidojo~tweet-scraper/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        searchTerms: [`$${symbol.toUpperCase()}`],
        maxItems: 20,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      return {
        mentions: [],
        warning: `Twitter/Apify HTTP ${response.status} for ${symbol}`,
      };
    }

    const tweets = (await response.json()) as ApifyTweet[];
    const mentions: TwitterSocialMention[] = [];

    for (const tweet of tweets) {
      if (!tweet.createdAt || !tweet.text) {
        continue;
      }
      const createdMs = Date.parse(tweet.createdAt);
      if (!Number.isFinite(createdMs) || createdMs < cutoffMs) {
        continue;
      }

      const label = labelSocialText(tweet.text);
      mentions.push({
        source: "twitter",
        text: tweet.text.slice(0, 500),
        likes: tweet.likeCount ?? 0,
        retweets: tweet.retweetCount ?? 0,
        createdAt: new Date(createdMs).toISOString(),
        sentiment: label.sentiment,
        sentimentSource: label.sentimentSource,
        countedInStats: true,
      });
    }

    return { mentions, warning: null };
  } catch (error) {
    return {
      mentions: [],
      warning: `Twitter/Apify fetch failed for ${symbol}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function buildSourceLabel(sources: SocialSentimentSource[]): string {
  return sources.length > 0 ? sources.join(" + ") : "none";
}

function toStocktwitsMention(post: {
  text: string;
  createdMs: number;
  likes: number;
  sentiment: SocialSentimentLabel;
  sentimentSource: StocktwitsSocialMention["sentimentSource"];
  countedInStats: boolean;
}): StocktwitsSocialMention {
  return {
    source: "stocktwits",
    text: post.text.slice(0, 500),
    likes: post.likes,
    createdAt: new Date(post.createdMs).toISOString(),
    sentiment: post.sentiment,
    sentimentSource: post.sentimentSource,
    countedInStats: post.countedInStats,
  };
}

interface PendingSymbolSentiment {
  symbol: string;
  warnings: string[];
  returned: SocialSentimentSource[];
  error?: string;
  stocktwitsMessages: RawStocktwitsPost[];
  truncated: boolean;
  otherMentions: SocialMention[];
  otherFetched: number;
}

async function collectSymbolSentiment(
  symbol: string,
  lookbackHours: number,
  sources: SocialSentimentSource[],
): Promise<PendingSymbolSentiment> {
  const upper = symbol.toUpperCase();
  const cutoffMs = Date.now() - lookbackHours * 60 * 60 * 1000;
  const warnings: string[] = [];
  const returned: SocialSentimentSource[] = [];
  const pending: PendingSymbolSentiment = {
    symbol: upper,
    warnings,
    returned,
    stocktwitsMessages: [],
    truncated: false,
    otherMentions: [],
    otherFetched: 0,
  };

  try {
    if (sources.includes("stocktwits")) {
      const stocktwits = await fetchStocktwitsMessages(upper, cutoffMs);
      if (stocktwits.warning) {
        warnings.push(stocktwits.warning);
      }
      pending.stocktwitsMessages = stocktwits.messages;
      pending.truncated = stocktwits.truncated;
      if (stocktwits.messages.length > 0) {
        returned.push("stocktwits");
      }
    }

    if (sources.includes("reddit") && isRedditOAuthEnabled()) {
      const reddit = await fetchRedditMentions(upper, cutoffMs);
      warnings.push(...reddit.warnings);
      if (reddit.mentions.length > 0) {
        returned.push("reddit");
      }
      pending.otherFetched += reddit.mentions.length;
      pending.otherMentions.push(...reddit.mentions);
    }

    if (sources.includes("twitter") && process.env.APIFY_TOKEN?.trim()) {
      const twitter = await fetchTwitterMentions(upper, cutoffMs);
      if (twitter.warning) {
        warnings.push(twitter.warning);
      }
      if (twitter.mentions.length > 0) {
        returned.push("twitter");
      }
      pending.otherFetched += twitter.mentions.length;
      pending.otherMentions.push(...twitter.mentions);
    }
  } catch (error) {
    pending.error = error instanceof Error ? error.message : String(error);
    pending.warnings = [`Social sentiment fetch failed for ${upper}: ${pending.error}`];
  }

  return pending;
}

function finalizeSymbolSentiment(
  pending: PendingSymbolSentiment,
  lookbackHours: number,
  templateAuthors: ReadonlySet<string>,
): { result: SymbolSocialSentiment; warnings: string[]; returned: SocialSentimentSource[] } {
  if (pending.error) {
    return {
      warnings: pending.warnings,
      returned: pending.returned,
      result: {
        symbol: pending.symbol,
        summary: computeSocialSummary(pending.symbol, [], {
          fetchedCount: 0,
          duplicatesRemoved: 0,
          offTopicRemoved: 0,
          botRemoved: 0,
          botReasons: emptyBotReasons(),
          distinctAuthors: 0,
          requestedLookbackHours: lookbackHours,
          coverageHours: 0,
        }),
        mentions: [],
        error: pending.error,
      },
    };
  }

  const cleaned = cleanStocktwitsPosts(pending.symbol, pending.stocktwitsMessages, {
    templateAuthorIds: templateAuthors,
  });
  const mentions: SocialMention[] = [
    ...cleaned.posts.map(toStocktwitsMention),
    ...pending.otherMentions,
  ];
  mentions.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const summary = computeSocialSummary(pending.symbol, mentions, {
    fetchedCount: pending.stocktwitsMessages.length + pending.otherFetched,
    duplicatesRemoved: cleaned.duplicatesRemoved,
    offTopicRemoved: cleaned.offTopicRemoved,
    botRemoved: cleaned.botRemoved,
    botReasons: cleaned.botReasons,
    distinctAuthors: cleaned.distinctAuthors,
    requestedLookbackHours: lookbackHours,
    coverageHours: coverageHours(mentions.map((mention) => Date.parse(mention.createdAt))),
    truncated: pending.truncated,
  });

  return {
    warnings: pending.warnings,
    returned: pending.returned,
    result: {
      symbol: pending.symbol,
      summary,
      mentions: mentions.slice(0, MENTIONS_RETURN_CAP),
    },
  };
}

/**
 * Social sentiment from Reddit, StockTwits, and optional Twitter (Apify).
 */
export async function getSocialSentiment(
  symbols: string[],
  lookbackHours: number,
  sources: SocialSentimentSource[],
): Promise<SocialSentimentResponse> {
  const activeSources =
    sources.length > 0
      ? sources
      : (["reddit", "stocktwits", "twitter"] as SocialSentimentSource[]);

  const sourcesSkipped: SocialSentimentSource[] = [];
  if (activeSources.includes("reddit") && !isRedditOAuthEnabled()) {
    sourcesSkipped.push("reddit");
  }
  if (activeSources.includes("twitter") && !process.env.APIFY_TOKEN?.trim()) {
    sourcesSkipped.push("twitter");
  }
  const runnable = activeSources.filter((source) => !sourcesSkipped.includes(source));

  const key = `social:v3:${symbols.join(",")}:${lookbackHours}:${activeSources.join(",")}`;
  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    key,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings: string[] = [];
      const returned = new Set<SocialSentimentSource>();
      const pending = [];
      for (const symbol of symbols) {
        pending.push(await collectSymbolSentiment(symbol, lookbackHours, runnable));
      }
      const templateAuthors = templateAuthorIds(
        pending.flatMap((item) => item.stocktwitsMessages),
      );
      const results: SymbolSocialSentiment[] = [];
      for (const item of pending) {
        const fetched = finalizeSymbolSentiment(item, lookbackHours, templateAuthors);
        warnings.push(...fetched.warnings);
        for (const source of fetched.returned) {
          returned.add(source);
        }
        results.push(fetched.result);
      }

      return {
        results,
        warnings: [...new Set(warnings)],
        sources: [...returned],
      };
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: buildSourceLabel(data.sources),
    dataFreshness: fromCache ? "cached" : "fresh",
    warnings: data.warnings,
    cached: fromCache,
    cachedAt,
    lookbackHours,
    requestedLookbackHours: lookbackHours,
    sourcesSkipped,
    results: data.results,
  };
}
