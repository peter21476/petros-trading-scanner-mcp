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

/**
 * Keyword-based social sentiment scoring (no external NLP library).
 */
export function simpleSocialSentiment(text: string): SocialSentimentLabel {
  const lower = text.toLowerCase();
  const bullScore = BULLISH_WORDS.filter((word) => lower.includes(word)).length;
  const bearScore = BEARISH_WORDS.filter((word) => lower.includes(word)).length;

  if (bullScore > bearScore) {
    return "bullish";
  }
  if (bearScore > bullScore) {
    return "bearish";
  }
  return "neutral";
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
