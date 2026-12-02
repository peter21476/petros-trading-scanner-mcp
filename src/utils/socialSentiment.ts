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

const PROMO_PHRASES = [
  "free trial",
  "real time alerts",
  "click on profile",
  "trade ideas",
];

const NEAR_DUPLICATE_JACCARD = 0.8;
const NEW_ACCOUNT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const NEW_ACCOUNT_POST_MIN = 5;
const TEMPLATE_AUTHOR_MIN = 3;
const REPEATED_TEMPLATE_MIN = 5;

const ARTICLE_HOSTS = [
  "reuters.com",
  "bloomberg.com",
  "cnbc.com",
  "seekingalpha.com",
  "marketwatch.com",
  "benzinga.com",
  "wsj.com",
  "barrons.com",
  "finance.yahoo.com",
  "yahoo.com",
  "forbes.com",
  "businessinsider.com",
  "thestreet.com",
  "zacks.com",
  "fool.com",
  "investing.com",
  "ft.com",
  "nytimes.com",
  "washingtonpost.com",
  "apnews.com",
  "bbc.com",
  "cnn.com",
  "techcrunch.com",
  "globenewswire.com",
  "prnewswire.com",
  "businesswire.com",
  "globaltradersacademy.com",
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
  userId?: string;
  joinedAtMs?: number | null;
  userTag?: string | null;
  symbols?: string[];
}

export type BotReasonName =
  | "promo"
  | "article"
  | "template"
  | "newAccount"
  | "automated"
  | "repeated";

export type BotReasonCounts = Record<BotReasonName, number>;

export interface CleanedStocktwitsPost {
  text: string;
  createdMs: number;
  likes: number;
  username: string;
  userId: string;
  sentiment: SocialSentimentLabel;
  sentimentSource: SentimentSource;
  countedInStats: boolean;
}

export interface CleanedStocktwitsResult {
  posts: CleanedStocktwitsPost[];
  duplicatesRemoved: number;
  offTopicRemoved: number;
  botRemoved: number;
  botReasons: BotReasonCounts;
  distinctAuthors: number;
}

export interface CleanStocktwitsOptions {
  /** Authors already known to post the template, including other symbols in this call. */
  templateAuthorIds?: ReadonlySet<string>;
  nowMs?: number;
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

/**
 * Comparison form only. Display text stays on the original normalized post.
 * Apostrophes are deleted so "didn't" matches "didnt". Other punctuation splits
 * tokens, so "0.80" is "0" and "80" and a one-word prefix still clears 0.8.
 */
export function comparisonWords(text: string, target: string): Set<string> {
  let value = normalizeSocialText(text).toLowerCase();
  value = value.replace(/\bodte\b/g, "0dte");
  value = value.replace(/['’‘]/g, "");
  value = value.replace(/\p{Extended_Pictographic}/gu, " ");
  value = value.replace(/\p{P}/gu, " ");
  value = value.replace(/[$%+]/g, " ");
  const ticker = target.toLowerCase();
  return new Set(
    value.split(/\s+/).filter((word) => word.length > 0 && word !== ticker),
  );
}

export function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) {
    return 1;
  }
  let intersection = 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = smaller === left ? right : left;
  for (const word of smaller) {
    if (larger.has(word)) {
      intersection += 1;
    }
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

export function isNearDuplicate(left: Set<string>, right: Set<string>): boolean {
  return jaccardSimilarity(left, right) >= NEAR_DUPLICATE_JACCARD - 1e-9;
}

/** Lowercase prose, a hedge, and a wire attribution, with no first person. */
export function isTemplateShaped(text: string): boolean {
  const prose = normalizeSocialText(text)
    .replace(cashtagPattern(), " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!/^[a-z]/.test(prose)) {
    return false;
  }
  const lower = prose.toLowerCase();
  const hedged = /\bseems\b/.test(lower) || /\blooks like\b/.test(lower);
  const attributed = /\bper reports\b/.test(lower) || /\bper reuters\b/.test(lower);
  return hedged && attributed && !hasFirstPerson(lower);
}

export function templateAuthorIds(messages: RawStocktwitsPost[]): Set<string> {
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (!isTemplateShaped(message.body)) {
      continue;
    }
    const id = authorId(message);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const authors = new Set<string>();
  for (const [id, count] of counts) {
    if (count >= TEMPLATE_AUTHOR_MIN) {
      authors.add(id);
    }
  }
  return authors;
}

export function emptyBotReasons(): BotReasonCounts {
  return {
    promo: 0,
    article: 0,
    template: 0,
    newAccount: 0,
    automated: 0,
    repeated: 0,
  };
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
 * Every kept post is returned. Only the newest post per author counts in stats.
 */
export function cleanStocktwitsPosts(
  target: string,
  messages: RawStocktwitsPost[],
  options?: CleanStocktwitsOptions,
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

  const exact = [...earliest.values()].sort((left, right) => left.createdMs - right.createdMs);
  const diverse: Array<RawStocktwitsPost & { text: string; words: Set<string> }> = [];
  for (const post of exact) {
    const words = comparisonWords(post.text, upper);
    if (diverse.some((kept) => isNearDuplicate(words, kept.words))) {
      duplicatesRemoved += 1;
      continue;
    }
    diverse.push({ ...post, words });
  }

  const onTopic: Array<RawStocktwitsPost & { text: string }> = [];
  let offTopicRemoved = 0;
  for (const post of diverse) {
    if (isPrimarySubject(upper, primaryCashtags(post))) {
      onTopic.push(post);
    } else {
      offTopicRemoved += 1;
    }
  }

  const templateCounts = new Map<string, number>();
  for (const post of onTopic) {
    const templateKey = `${authorId(post)}::${messageTemplate(post.text)}`;
    templateCounts.set(templateKey, (templateCounts.get(templateKey) ?? 0) + 1);
  }

  const templateAuthors = options?.templateAuthorIds ?? templateAuthorIds(messages);
  const newAccounts = prolificNewAccounts(messages, options?.nowMs ?? Date.now());
  const botReasons = emptyBotReasons();
  const posts: CleanedStocktwitsPost[] = [];
  for (const post of onTopic) {
    const templateKey = `${authorId(post)}::${messageTemplate(post.text)}`;
    const reason = classifyBot(post, {
      repeated: (templateCounts.get(templateKey) ?? 0) > REPEATED_TEMPLATE_MIN,
      templateAuthor: templateAuthors.has(authorId(post)),
      newAccount: newAccounts.has(authorId(post)),
    });
    if (reason) {
      botReasons[reason] += 1;
      continue;
    }
    const label = labelSocialText(post.text, post.userTag);
    posts.push({
      text: post.text,
      createdMs: post.createdMs,
      likes: post.likes,
      username: post.username,
      userId: authorId(post),
      sentiment: label.sentiment,
      sentimentSource: label.sentimentSource,
      countedInStats: true,
    });
  }

  const newestByAuthor = new Map<string, CleanedStocktwitsPost>();
  for (const post of posts) {
    const current = newestByAuthor.get(post.userId);
    if (!current || post.createdMs > current.createdMs) {
      newestByAuthor.set(post.userId, post);
    }
  }
  for (const post of posts) {
    post.countedInStats = newestByAuthor.get(post.userId) === post;
  }

  posts.sort((left, right) => right.createdMs - left.createdMs);
  const botRemoved = Object.values(botReasons).reduce((sum, count) => sum + count, 0);
  return {
    posts,
    duplicatesRemoved,
    offTopicRemoved,
    botRemoved,
    botReasons,
    distinctAuthors: newestByAuthor.size,
  };
}

export function coverageHours(createdMs: number[]): number {
  if (createdMs.length === 0) {
    return 0;
  }
  const span = Math.max(...createdMs) - Math.min(...createdMs);
  return Number((span / 3_600_000).toFixed(2));
}

function authorId(post: Pick<RawStocktwitsPost, "userId" | "username">): string {
  const id = post.userId?.trim();
  if (id) {
    return id;
  }
  return post.username.trim().toLowerCase() || "unknown";
}

function prolificNewAccounts(messages: RawStocktwitsPost[], nowMs: number): Set<string> {
  const counts = new Map<string, { count: number; joinedAtMs: number | null }>();
  for (const message of messages) {
    const id = authorId(message);
    const row = counts.get(id) ?? { count: 0, joinedAtMs: null };
    row.count += 1;
    if (row.joinedAtMs == null && message.joinedAtMs != null) {
      row.joinedAtMs = message.joinedAtMs;
    }
    counts.set(id, row);
  }
  const authors = new Set<string>();
  for (const [id, row] of counts) {
    if (row.count < NEW_ACCOUNT_POST_MIN || row.joinedAtMs == null) {
      continue;
    }
    const age = nowMs - row.joinedAtMs;
    if (age >= 0 && age < NEW_ACCOUNT_WINDOW_MS) {
      authors.add(id);
    }
  }
  return authors;
}

function classifyBot(
  post: RawStocktwitsPost & { text: string },
  flags: { repeated: boolean; templateAuthor: boolean; newAccount: boolean },
): BotReasonName | null {
  const lower = post.text.toLowerCase();
  if (PROMO_PHRASES.some((phrase) => lower.includes(phrase))) {
    return "promo";
  }
  if (isArticlePost(post.text)) {
    return "article";
  }
  if (isAutomatedPost(post.text)) {
    return "automated";
  }
  if (flags.repeated) {
    return "repeated";
  }
  if (flags.templateAuthor && isTemplateShaped(post.text)) {
    return "template";
  }
  if (flags.newAccount) {
    return "newAccount";
  }
  return null;
}

function isArticlePost(text: string): boolean {
  const normalized = normalizeSocialText(text);
  const lower = normalized.toLowerCase();
  if (lower.includes("read the article for full details")) {
    return true;
  }
  return /source\s*:/.test(lower) && hasArticleLink(normalized);
}

function hasArticleLink(text: string): boolean {
  const urls = text.match(/https?:\/\/[^\s<>"')]+/gi) ?? [];
  return urls.some((raw) => {
    try {
      const url = new URL(raw.replace(/[.,]+$/, ""));
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (host === "x.com" || host === "twitter.com" || host === "t.co") {
        return false;
      }
      if (host === "stocktwits.com") {
        return /\/news\/|\/article/i.test(url.pathname);
      }
      return (
        /article|news|story/i.test(`${host}${url.pathname}`) ||
        ARTICLE_HOSTS.some((known) => host === known || host.endsWith(`.${known}`))
      );
    } catch {
      return false;
    }
  });
}

function hasFirstPerson(lower: string): boolean {
  return /\b(i|me|my|mine|we|our|ours|us)\b/.test(lower) ||
    /\b(i|we)['’](m|ve|d|ll|re)\b/.test(lower);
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
