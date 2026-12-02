import { logger } from "../utils/logger.js";
import type { RedditSocialMention } from "../types/marketResearch.js";
import { labelSocialText } from "../utils/socialSentiment.js";

const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const OAUTH_BASE = "https://oauth.reddit.com";
const DEFAULT_USER_AGENT = "petros-trading-mcp/1.0 (market research)";

interface RedditOAuthConfig {
  clientId: string;
  clientSecret: string;
  userAgent: string;
  username?: string;
  password?: string;
}

interface RedditTokenCache {
  accessToken: string;
  expiresAt: number;
}

let tokenCache: RedditTokenCache | null = null;

export function isRedditOAuthEnabled(): boolean {
  return Boolean(
    process.env.REDDIT_CLIENT_ID?.trim() &&
      process.env.REDDIT_CLIENT_SECRET?.trim(),
  );
}

function getConfig(): RedditOAuthConfig | null {
  const clientId = process.env.REDDIT_CLIENT_ID?.trim();
  const clientSecret = process.env.REDDIT_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return null;
  }

  return {
    clientId,
    clientSecret,
    userAgent: process.env.REDDIT_USER_AGENT?.trim() || DEFAULT_USER_AGENT,
    username: process.env.REDDIT_USERNAME?.trim(),
    password: process.env.REDDIT_PASSWORD?.trim(),
  };
}

async function fetchAccessToken(config: RedditOAuthConfig): Promise<string | null> {
  const auth = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString(
    "base64",
  );
  const body = new URLSearchParams();
  if (config.username && config.password) {
    body.set("grant_type", "password");
    body.set("username", config.username);
    body.set("password", config.password);
  } else {
    body.set("grant_type", "client_credentials");
  }

  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "User-Agent": config.userAgent,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });

    if (!response.ok) {
      logger.warn("[reddit_oauth] token request failed", {
        status: response.status,
      });
      return null;
    }

    const data = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      return null;
    }

    tokenCache = {
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 - 60_000,
    };
    return data.access_token;
  } catch (error) {
    logger.warn("[reddit_oauth] token fetch error", { error: String(error) });
    return null;
  }
}

async function getAccessToken(): Promise<string | null> {
  const config = getConfig();
  if (!config) {
    return null;
  }
  if (tokenCache && tokenCache.expiresAt > Date.now()) {
    return tokenCache.accessToken;
  }
  return fetchAccessToken(config);
}

interface RedditOAuthPost {
  title?: string;
  selftext?: string;
  score?: number;
  upvote_ratio?: number;
  num_comments?: number;
  permalink?: string;
  created_utc?: number;
  subreddit?: string;
}

interface RedditOAuthListing {
  data?: {
    children?: Array<{ data?: RedditOAuthPost }>;
  };
}

function postToMention(post: RedditOAuthPost): RedditSocialMention | null {
  if (!post.title || post.created_utc == null) {
    return null;
  }
  const text = `${post.title} ${(post.selftext ?? "").slice(0, 500)}`;
  const label = labelSocialText(text);
  return {
    source: "reddit",
    subreddit: post.subreddit ?? "unknown",
    title: post.title.slice(0, 200),
    score: post.score ?? 0,
    upvoteRatio: post.upvote_ratio ?? 0,
    numComments: post.num_comments ?? 0,
    url: `https://reddit.com${post.permalink ?? ""}`,
    createdAt: new Date(post.created_utc * 1000).toISOString(),
    sentiment: label.sentiment,
    sentimentSource: label.sentimentSource,
    countedInStats: true,
  };
}

/**
 * Search subreddits via Reddit OAuth API (oauth.reddit.com).
 * Requires REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET.
 */
export async function fetchRedditOAuthMentions(
  symbol: string,
  subreddits: readonly string[],
  cutoffMs: number,
): Promise<{ mentions: RedditSocialMention[]; warnings: string[] }> {
  const config = getConfig();
  const warnings: string[] = [];
  if (!config) {
    return { mentions: [], warnings: [] };
  }

  const token = await getAccessToken();
  if (!token) {
    warnings.push("Reddit OAuth token unavailable — check REDDIT_CLIENT_ID/SECRET");
    return { mentions: [], warnings };
  }

  const mentions: RedditSocialMention[] = [];

  for (const subreddit of subreddits) {
    const url = `${OAUTH_BASE}/r/${subreddit}/search?q=${encodeURIComponent(symbol)}&sort=new&restrict_sr=1&limit=25&t=day`;
    try {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": config.userAgent,
        },
      });

      if (response.status === 401) {
        tokenCache = null;
        warnings.push("Reddit OAuth token expired — retry on next request");
        continue;
      }

      if (!response.ok) {
        logger.debug("[reddit_oauth] search failed", {
          subreddit,
          status: response.status,
        });
        continue;
      }

      const data = (await response.json()) as RedditOAuthListing;
      for (const child of data.data?.children ?? []) {
        const post = child.data;
        if (!post?.created_utc || post.created_utc * 1000 < cutoffMs) {
          continue;
        }
        const mention = postToMention(post);
        if (mention) {
          mentions.push(mention);
        }
      }
    } catch (error) {
      logger.debug("[reddit_oauth] search error", {
        subreddit,
        error: String(error),
      });
    }
  }

  return { mentions, warnings };
}

/**
 * Fallback: pull recent posts from a subreddit and filter by symbol in title/body.
 * Mirrors Devvit RedditAPIClient.getNewPosts() pattern for external servers.
 */
export async function fetchRedditOAuthNewPosts(
  symbol: string,
  subreddits: readonly string[],
  cutoffMs: number,
): Promise<{ mentions: RedditSocialMention[]; warnings: string[] }> {
  const config = getConfig();
  const warnings: string[] = [];
  if (!config) {
    return { mentions: [], warnings: [] };
  }

  const token = await getAccessToken();
  if (!token) {
    return { mentions: [], warnings };
  }

  const upper = symbol.toUpperCase();
  const pattern = new RegExp(`\\b\\$?${upper}\\b`, "i");
  const mentions: RedditSocialMention[] = [];

  for (const subreddit of subreddits) {
    const url = `${OAUTH_BASE}/r/${subreddit}/new?limit=100`;
    try {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": config.userAgent,
        },
      });
      if (!response.ok) {
        continue;
      }

      const data = (await response.json()) as RedditOAuthListing;
      for (const child of data.data?.children ?? []) {
        const post = child.data;
        if (!post?.created_utc || post.created_utc * 1000 < cutoffMs) {
          continue;
        }
        const text = `${post.title ?? ""} ${post.selftext ?? ""}`;
        if (!pattern.test(text)) {
          continue;
        }
        const mention = postToMention({ ...post, subreddit });
        if (mention) {
          mentions.push(mention);
        }
      }
    } catch (error) {
      logger.debug("[reddit_oauth] new posts error", {
        subreddit,
        error: String(error),
      });
    }
  }

  return { mentions, warnings };
}
