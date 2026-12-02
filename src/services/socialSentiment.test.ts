import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeSocialSummary } from "../services/socialSentiment.js";
import {
  cleanStocktwitsPosts,
  normalizeSocialText,
  simpleSocialSentiment,
  type RawStocktwitsPost,
} from "../utils/socialSentiment.js";
import type { SocialMention } from "../types/marketResearch.js";

function post(overrides: Partial<RawStocktwitsPost> & Pick<RawStocktwitsPost, "body">): RawStocktwitsPost {
  return {
    createdMs: overrides.createdMs ?? 1_000,
    likes: overrides.likes ?? 0,
    username: overrides.username ?? "trader",
    userTag: overrides.userTag ?? null,
    symbols: overrides.symbols ?? ["AVGO"],
    body: overrides.body,
  };
}

describe("socialSentiment utils", () => {
  it("scores bullish keywords", () => {
    assert.equal(simpleSocialSentiment("HOOD to the moon, buy calls YOLO"), "bullish");
  });

  it("scores bearish keywords", () => {
    assert.equal(simpleSocialSentiment("puts only, crash incoming, sell"), "bearish");
  });

  it("returns neutral when balanced", () => {
    assert.equal(simpleSocialSentiment("HOOD earnings report today"), "neutral");
  });
});

describe("computeSocialSummary", () => {
  it("aggregates sentiment percentages and buzz level", () => {
    const mentions: SocialMention[] = [
      {
        source: "reddit",
        subreddit: "wallstreetbets",
        title: "moon rocket",
        score: 100,
        upvoteRatio: 0.9,
        numComments: 20,
        url: "https://reddit.com/r/wsb/1",
        createdAt: new Date().toISOString(),
        sentiment: "bullish",
        sentimentSource: "keyword",
      },
      {
        source: "stocktwits",
        text: "bearish dump",
        likes: 5,
        createdAt: new Date().toISOString(),
        sentiment: "bearish",
        sentimentSource: "keyword",
      },
    ];

    const summary = computeSocialSummary("HOOD", mentions);
    assert.equal(summary.totalMentions, 2);
    assert.equal(summary.wsbMentions, 1);
    assert.equal(summary.bullishPct, 50);
    assert.equal(summary.bearishPct, 50);
    assert.equal(summary.buzzLevel, "low");
    assert.ok(summary.topPost);
  });

  it("returns insufficient data when no mentions survive", () => {
    const summary = computeSocialSummary("AMC", []);
    assert.equal(summary.totalMentions, 0);
    assert.equal(summary.cleanedPosts, 0);
    assert.equal(summary.confidence, "low");
    assert.equal(summary.overallSentiment, "insufficient data");
  });

  it("chooses the most recent post when likes tie", () => {
    const older: SocialMention = {
      source: "stocktwits",
      text: "older",
      likes: 4,
      createdAt: "2026-12-02T12:00:00.000Z",
      sentiment: "neutral",
      sentimentSource: "none",
    };
    const newer: SocialMention = {
      source: "stocktwits",
      text: "newer",
      likes: 4,
      createdAt: "2026-12-02T14:00:00.000Z",
      sentiment: "neutral",
      sentimentSource: "none",
    };
    const summary = computeSocialSummary("AVGO", [older, newer]);
    assert.equal(summary.topPost && "text" in summary.topPost ? summary.topPost.text : null, "newer");
  });
});

describe("cleanStocktwitsPosts", () => {
  it("decodes entities, strips invisible characters, and keeps one earliest copy", () => {
    const cleaned = cleanStocktwitsPosts("AVGO", [
      post({
        body: "$AVGO 345C 0.80 0dte",
        createdMs: 3_000,
        symbols: ["AVGO"],
      }),
      post({
        body: "$AVGO\u200b 345C 0.80 0dte",
        createdMs: 2_000,
        symbols: ["AVGO"],
      }),
      post({
        body: "$AVGO 345C 0.80 0dte",
        createdMs: 1_000,
        likes: 2,
        symbols: ["AVGO"],
      }),
    ]);
    assert.equal(normalizeSocialText("Don&#39;t &gt;2.5x"), "Don't >2.5x");
    assert.equal(cleaned.duplicatesRemoved, 2);
    assert.equal(cleaned.posts.length, 1);
    assert.equal(cleaned.posts[0]?.createdMs, 1_000);
    assert.equal(cleaned.posts[0]?.text, "$AVGO 345C 0.80 0dte");
  });

  it("drops other tickers and posts with three or more cashtags", () => {
    const cleaned = cleanStocktwitsPosts("AVGO", [
      post({ body: "$SLAB supply chain", symbols: ["SLAB", "AVGO"] }),
      post({ body: "$BUSER something", symbols: ["BUSER"] }),
      post({
        body: "$NVDA why no $AMD or $AVGO chips in China",
        symbols: ["NVDA", "AMD", "AVGO"],
      }),
      post({
        body: "$AVGO custom silicon rides on credit not just orders today",
        symbols: ["AVGO"],
        createdMs: 5_000,
      }),
    ]);
    assert.equal(cleaned.offTopicRemoved, 3);
    assert.equal(cleaned.posts.length, 1);
    assert.equal(cleaned.posts[0]?.text.includes("$AVGO custom silicon"), true);
  });

  it("excludes options-flow bots and repeated templates", () => {
    const repeated = Array.from({ length: 6 }, (_, index) =>
      post({
        body: `$AVGO sweep alert strike ${index} size 10`,
        username: "alerter",
        createdMs: index,
        symbols: ["AVGO"],
      }),
    );
    const cleaned = cleanStocktwitsPosts("AVGO", [
      ...repeated,
      post({
        body: "Options Flow Alert (1 day delay) $AVGO $3.5M CALL 325C. Data only, not financial advice.",
        username: "itsallaboutheoptions",
        symbols: ["AVGO"],
        createdMs: 9_000,
      }),
      post({
        body: "$AVGO still the best custom silicon story this quarter",
        symbols: ["AVGO"],
        createdMs: 8_000,
        userTag: "Bullish",
      }),
    ]);
    assert.equal(cleaned.botRemoved, 7);
    assert.equal(cleaned.posts.length, 1);
    assert.equal(cleaned.posts[0]?.sentiment, "bullish");
    assert.equal(cleaned.posts[0]?.sentimentSource, "user_tag");
  });

  it("does not label a cashtag-only post bullish or bearish", () => {
    const cleaned = cleanStocktwitsPosts("AVGO", [
      post({ body: "$AVGO", userTag: "Bullish", symbols: ["AVGO"] }),
      post({ body: "$AVGO\u200b", userTag: "Bearish", symbols: ["AVGO"], createdMs: 2_000 }),
    ]);
    assert.equal(cleaned.posts.length, 1);
    assert.equal(cleaned.posts[0]?.sentiment, "neutral");
    assert.equal(cleaned.posts[0]?.sentimentSource, "none");
  });
});
