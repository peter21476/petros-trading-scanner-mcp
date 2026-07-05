import { CACHE_TTL, getCachedWithMeta } from "./cache.js";
import { safeFetchJson } from "./http.js";
import {
  fetchRedditOAuthMentions,
  fetchRedditOAuthNewPosts,
  isRedditOAuthEnabled,
} from "./redditOAuth.js";
import { logger } from "../utils/logger.js";
import {
  mentionEngagement,
  simpleSocialSentiment,
} from "../utils/socialSentiment.js";
import type {
  RedditSocialMention,
  SocialMention,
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
const MAX_MENTIONS_PER_SYMBOL = 50;
const TWITTER_SKIP_WARNING =
  "Twitter/X requires APIFY_TOKEN env var (free tier available at apify.com)";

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
  body?: string;
  created_at?: string;
  likes?: { total?: number };
  entities?: {
    sentiment?: { basic?: string };
  };
}

interface StocktwitsResponse {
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

function normalizeStocktwitsSentiment(
  label: string | undefined,
  body: string,
): SocialSentimentLabel {
  const lower = (label ?? "").toLowerCase();
  if (lower === "bullish") {
    return "bullish";
  }
  if (lower === "bearish") {
    return "bearish";
  }
  return simpleSocialSentiment(body);
}

/**
 * Aggregate mention stats for one symbol.
 */
export function computeSocialSummary(
  symbol: string,
  mentions: SocialMention[],
): SocialSentimentSummary {
  if (mentions.length === 0) {
    return { symbol, totalMentions: 0 };
  }

  const sentiments = mentions.map((mention) => mention.sentiment);
  const bullish = sentiments.filter((value) => value === "bullish").length;
  const bearish = sentiments.filter((value) => value === "bearish").length;
  const neutral = sentiments.filter((value) => value === "neutral").length;
  const total = sentiments.length;

  const bullPct = Number(((bullish / total) * 100).toFixed(1));
  const bearPct = Number(((bearish / total) * 100).toFixed(1));
  const neutralPct = Number(((neutral / total) * 100).toFixed(1));

  const engagementScore = mentions.reduce(
    (sum, mention) => sum + mentionEngagement(mention),
    0,
  );

  let overallSentiment: SocialSentimentLabel = "neutral";
  if (bullPct > 55) {
    overallSentiment = "bullish";
  } else if (bearPct > 55) {
    overallSentiment = "bearish";
  }

  const wsbMentions = mentions.filter(
    (mention) => mention.source === "reddit" && mention.subreddit === "wallstreetbets",
  ).length;

  const topPost =
    mentions.reduce<SocialMention | null>((best, mention) => {
      if (!best) {
        return mention;
      }
      return mentionEngagement(mention) > mentionEngagement(best) ? mention : best;
    }, null) ?? null;

  return {
    symbol,
    totalMentions: total,
    bullishPct: bullPct,
    bearishPct: bearPct,
    neutralPct: neutralPct,
    overallSentiment,
    engagementScore,
    wsbMentions,
    buzzLevel: total > 20 ? "high" : total > 5 ? "medium" : "low",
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
          subredditPosts.push({
            source: "reddit",
            subreddit,
            title: p.title.slice(0, 200),
            score: p.score ?? 0,
            upvoteRatio: p.upvote_ratio ?? 0,
            numComments: p.num_comments ?? 0,
            url: `https://reddit.com${p.permalink ?? ""}`,
            createdAt: new Date(p.created_utc * 1000).toISOString(),
            sentiment: simpleSocialSentiment(text),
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

async function fetchStocktwitsMentions(
  symbol: string,
  cutoffMs: number,
): Promise<StocktwitsSocialMention[]> {
  const mentions: StocktwitsSocialMention[] = [];
  const url = `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`;

  try {
    const data = await safeFetchJson<StocktwitsResponse>(url, {
      headers: { "User-Agent": STOCKTWITS_USER_AGENT },
    });
    const messages = data?.messages ?? [];

    for (const msg of messages) {
      if (!msg.body || !msg.created_at) {
        continue;
      }
      const createdMs = parseStocktwitsDate(msg.created_at);
      if (createdMs < cutoffMs) {
        continue;
      }

      mentions.push({
        source: "stocktwits",
        text: msg.body.slice(0, 200),
        likes: msg.likes?.total ?? 0,
        createdAt: new Date(createdMs).toISOString(),
        sentiment: normalizeStocktwitsSentiment(
          msg.entities?.sentiment?.basic,
          msg.body,
        ),
      });
    }
  } catch (error) {
    logger.debug("[social_sentiment] StockTwits fetch failed", {
      symbol,
      error: String(error),
    });
  }

  return mentions;
}

async function fetchTwitterMentions(
  symbol: string,
  cutoffMs: number,
): Promise<{ mentions: TwitterSocialMention[]; warning: string | null }> {
  const token = process.env.APIFY_TOKEN?.trim();
  if (!token) {
    return { mentions: [], warning: TWITTER_SKIP_WARNING };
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

      mentions.push({
        source: "twitter",
        text: tweet.text.slice(0, 200),
        likes: tweet.likeCount ?? 0,
        retweets: tweet.retweetCount ?? 0,
        createdAt: new Date(createdMs).toISOString(),
        sentiment: simpleSocialSentiment(tweet.text),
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
  return sources.join(" + ");
}

async function fetchSymbolSentiment(
  symbol: string,
  lookbackHours: number,
  sources: SocialSentimentSource[],
): Promise<{ result: SymbolSocialSentiment; warnings: string[] }> {
  const upper = symbol.toUpperCase();
  const cutoffMs = Date.now() - lookbackHours * 60 * 60 * 1000;
  const warnings: string[] = [];
  const mentions: SocialMention[] = [];

  try {
    if (sources.includes("reddit")) {
      const reddit = await fetchRedditMentions(upper, cutoffMs);
      mentions.push(...reddit.mentions);
      warnings.push(...reddit.warnings);
    }
    if (sources.includes("stocktwits")) {
      mentions.push(...(await fetchStocktwitsMentions(upper, cutoffMs)));
    }
    if (sources.includes("twitter")) {
      const twitter = await fetchTwitterMentions(upper, cutoffMs);
      mentions.push(...twitter.mentions);
      if (twitter.warning) {
        warnings.push(twitter.warning);
      }
    }

    mentions.sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );

    return {
      warnings,
      result: {
        symbol: upper,
        summary: computeSocialSummary(upper, mentions),
        mentions: mentions.slice(0, MAX_MENTIONS_PER_SYMBOL),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      warnings: [`Social sentiment fetch failed for ${upper}: ${message}`],
      result: {
        symbol: upper,
        summary: { symbol: upper, totalMentions: 0 },
        mentions: [],
        error: message,
      },
    };
  }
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

  const key = `social:${symbols.join(",")}:${lookbackHours}:${activeSources.join(",")}`;
  const { data, fromCache, cachedAt } = await getCachedWithMeta(
    key,
    CACHE_TTL.MARKET_DATA_MS,
    async () => {
      const warnings: string[] = [];
      if (
        activeSources.includes("twitter") &&
        !process.env.APIFY_TOKEN?.trim()
      ) {
        warnings.push(TWITTER_SKIP_WARNING);
      }

      const results: SymbolSocialSentiment[] = [];
      for (const symbol of symbols) {
        const { result, warnings: symbolWarnings } = await fetchSymbolSentiment(
          symbol,
          lookbackHours,
          activeSources,
        );
        warnings.push(...symbolWarnings);
        results.push(result);
      }

      return { results, warnings };
    },
  );

  return {
    timestamp: new Date().toISOString(),
    source: buildSourceLabel(
      activeSources.filter(
        (source) => source !== "twitter" || Boolean(process.env.APIFY_TOKEN?.trim()),
      ),
    ),
    dataFreshness: fromCache ? "cached" : "fresh",
    warnings: data.warnings,
    cached: fromCache,
    cachedAt,
    lookbackHours,
    results: data.results,
  };
}
