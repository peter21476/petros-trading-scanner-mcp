import type { SocialSentimentLabel } from "../types/marketResearch.js";

const BULLISH_WORDS = [
  "moon",
  "buy",
  "calls",
  "bull",
  "bullish",
  "up",
  "long",
  "yolo",
  "rocket",
  "gains",
  "breakout",
  "squeeze",
  "undervalued",
  "strong",
  "beat",
  "surge",
  "rally",
  "pump",
  "explode",
  "rip",
  "run",
];

const BEARISH_WORDS = [
  "puts",
  "short",
  "bear",
  "bearish",
  "down",
  "dump",
  "crash",
  "sell",
  "overvalued",
  "miss",
  "weak",
  "drop",
  "fall",
  "tank",
  "sink",
  "rekt",
  "bagholders",
  "bubble",
  "avoid",
];

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

const BOT_PHRASES = [
  "options flow alert",
  "data only, not financial advice",
  "unusual options activity",
];

function cashtagPattern(): RegExp {
  return /\$[A-Za-z][A-Za-z0-9.]*/g;
}

export type SentimentSource = "user_tag" | "keyword" | "none";

export interface RawStocktwitsPost {
  body: string;
  createdMs: number;
  likes: number;
  username: string;
  userTag?: string | null;
  symbols?: string[];
}

export interface CleanedStocktwitsPost {
  text: string;
  createdMs: number;
  likes: number;
  username: string;
  sentiment: SocialSentimentLabel;
  sentimentSource: SentimentSource;
}

export interface CleanedStocktwitsResult {
  posts: CleanedStocktwitsPost[];
  duplicatesRemoved: number;
  offTopicRemoved: number;
  botRemoved: number;
}

/**
 * Keyword-based social sentiment scoring (no external NLP library).
 * Matches whole words so "up" does not fire inside another token.
 */
export function simpleSocialSentiment(text: string): SocialSentimentLabel {
  const lower = text.toLowerCase();
  const bullScore = BULLISH_WORDS.filter((word) => hasWord(lower, word)).length;
  const bearScore = BEARISH_WORDS.filter((word) => hasWord(lower, word)).length;

  if (bullScore > bearScore) {
    return "bullish";
  }
  if (bearScore > bullScore) {
    return "bearish";
  }
  return "neutral";
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num: string) => safeCodePoint(Number.parseInt(num, 10)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match);
}

/** Decode entities, drop invisible characters, and collapse whitespace. */
export function normalizeSocialText(text: string): string {
  const decoded = decodeHtmlEntities(text);
  return decoded
    .replace(/[\u200B-\u200F\u2060\uFEFF\uFE00-\uFE0F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function labelSocialText(
  text: string,
  userTag?: string | null,
): { sentiment: SocialSentimentLabel; sentimentSource: SentimentSource } {
  const normalized = normalizeSocialText(text);
  if (isCashtagOnly(normalized)) {
    return { sentiment: "neutral", sentimentSource: "none" };
  }

  const tag = (userTag ?? "").trim().toLowerCase();
  if (tag === "bullish" || tag === "bearish") {
    return { sentiment: tag, sentimentSource: "user_tag" };
  }

  const words = normalized.split(" ").filter(Boolean);
  if (words.length < 4) {
    return { sentiment: "neutral", sentimentSource: "none" };
  }

  const keyword = simpleSocialSentiment(normalized);
  if (keyword === "neutral") {
    return { sentiment: "neutral", sentimentSource: "none" };
  }
  return { sentiment: keyword, sentimentSource: "keyword" };
}

export function primaryCashtags(post: Pick<RawStocktwitsPost, "body" | "symbols">): string[] {
  const fromMetadata = uniqueSymbols(post.symbols ?? []);
  if (fromMetadata.length > 0) {
    return fromMetadata;
  }
  return uniqueSymbols(
    [...normalizeSocialText(post.body).matchAll(cashtagPattern())].map((match) => match[0]!.slice(1)),
  );
}

export function isPrimarySubject(target: string, cashtags: string[]): boolean {
  if (cashtags.length === 0 || cashtags.length >= 3) {
    return false;
  }
  return cashtags[0] === target.toUpperCase();
}

export function isAutomatedPost(text: string): boolean {
  const lower = normalizeSocialText(text).toLowerCase();
  return BOT_PHRASES.some((phrase) => lower.includes(phrase));
}

/** Skeleton used to spot an account repeating the same alert shape. */
export function messageTemplate(text: string): string {
  return normalizeSocialText(text)
    .toLowerCase()
    .replace(cashtagPattern(), "$")
    .replace(/\d+(?:\.\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize, dedupe, drop off-topic and bot posts, then label what remains.
 * Statistics belong on `posts`; callers cap how many of them they return.
 */
export function cleanStocktwitsPosts(
  target: string,
  messages: RawStocktwitsPost[],
): CleanedStocktwitsResult {
  const upper = target.toUpperCase();
  const earliest = new Map<string, RawStocktwitsPost & { text: string }>();
  let duplicatesRemoved = 0;

  for (const message of messages) {
    const text = normalizeSocialText(message.body);
    if (!text) {
      continue;
    }
    const key = text.toLowerCase();
    const existing = earliest.get(key);
    if (!existing) {
      earliest.set(key, { ...message, text });
      continue;
    }
    duplicatesRemoved += 1;
    if (message.createdMs < existing.createdMs) {
      earliest.set(key, { ...message, text });
    }
  }

  const unique = [...earliest.values()];
  const onTopic: Array<RawStocktwitsPost & { text: string }> = [];
  let offTopicRemoved = 0;
  for (const post of unique) {
    if (isPrimarySubject(upper, primaryCashtags(post))) {
      onTopic.push(post);
    } else {
      offTopicRemoved += 1;
    }
  }

  const templateCounts = new Map<string, number>();
  for (const post of onTopic) {
    const templateKey = `${post.username.toLowerCase()}::${messageTemplate(post.text)}`;
    templateCounts.set(templateKey, (templateCounts.get(templateKey) ?? 0) + 1);
  }

  const posts: CleanedStocktwitsPost[] = [];
  let botRemoved = 0;
  for (const post of onTopic) {
    const templateKey = `${post.username.toLowerCase()}::${messageTemplate(post.text)}`;
    const repeatedTemplate = (templateCounts.get(templateKey) ?? 0) > 5;
    if (repeatedTemplate || isAutomatedPost(post.text)) {
      botRemoved += 1;
      continue;
    }
    const label = labelSocialText(post.text, post.userTag);
    posts.push({
      text: post.text,
      createdMs: post.createdMs,
      likes: post.likes,
      username: post.username,
      sentiment: label.sentiment,
      sentimentSource: label.sentimentSource,
    });
  }

  posts.sort((left, right) => right.createdMs - left.createdMs);
  return { posts, duplicatesRemoved, offTopicRemoved, botRemoved };
}

export function coverageHours(createdMs: number[]): number {
  if (createdMs.length === 0) {
    return 0;
  }
  const span = Math.max(...createdMs) - Math.min(...createdMs);
  return Number((span / 3_600_000).toFixed(2));
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`\\b${word}\\b`, "i").test(text);
}

function isCashtagOnly(text: string): boolean {
  const stripped = text.replace(cashtagPattern(), "").trim();
  return stripped.length === 0 && /\$[A-Za-z]/i.test(text);
}

function uniqueSymbols(symbols: string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const symbol of symbols) {
    const upper = symbol.toUpperCase();
    if (!upper || seen.has(upper)) {
      continue;
    }
    seen.add(upper);
    ordered.push(upper);
  }
  return ordered;
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
    return "";
  }
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

export function mentionEngagement(mention: {
  score?: number;
  likes?: number;
  numComments?: number;
  retweets?: number;
}): number {
  return (
    (mention.score ?? 0) +
    (mention.likes ?? 0) +
    (mention.numComments ?? 0) +
    (mention.retweets ?? 0)
  );
}
