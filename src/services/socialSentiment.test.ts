import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeSocialSummary } from "../services/socialSentiment.js";
import {
  cleanStocktwitsPosts,
  comparisonWords,
  jaccardSimilarity,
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
    userId: overrides.userId ?? overrides.username ?? "trader",
    joinedAtMs: overrides.joinedAtMs ?? null,
    userTag: overrides.userTag ?? null,
    symbols: overrides.symbols ?? ["AVGO"],
    body: overrides.body,
  };
}

function mention(text: string, createdAt: string, likes = 0): SocialMention {
  return {
    source: "stocktwits",
    text,
    likes,
    createdAt,
    sentiment: "neutral",
    sentimentSource: "none",
    countedInStats: true,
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

  it("collapses near-duplicates and keeps the earliest wording", () => {
    const cleaned = cleanStocktwitsPosts("AVGO", [
      post({ body: "ENTRY $AVGO 345C 0.80 Odte", createdMs: 3_000, userId: "ivory" }),
      post({ body: "$AVGO 345C 0.80 Odte", createdMs: 2_000, userId: "coles" }),
      post({ body: "$AVGO 345C 0.80 0dte", createdMs: 1_000, userId: "blaze" }),
      post({
        body: "$AVGO This hit 30% quick but I didn’t get the trim.",
        createdMs: 5_000,
        userId: "coles",
      }),
      post({
        body: "$AVGO this hit 30% quick but i didnt get the trim.",
        createdMs: 4_000,
        userId: "blaze",
      }),
      post({ body: "Targeting 345+ on $AVGO", createdMs: 7_000, userId: "one" }),
      post({ body: "$AVGO targeting 345+ on $AVGO", createdMs: 6_000, userId: "two" }),
    ]);
    assert.ok(
      jaccardSimilarity(
        comparisonWords("345C 0.80 Odte", "AVGO"),
        comparisonWords("345C 0.80 0dte", "AVGO"),
      ) >= 0.8,
    );
    assert.equal(cleaned.posts.length, 3);
    assert.equal(cleaned.duplicatesRemoved, 4);
    const texts = cleaned.posts.map((item) => item.text);
    assert.ok(texts.includes("$AVGO 345C 0.80 0dte"));
    assert.ok(texts.includes("$AVGO this hit 30% quick but i didnt get the trim."));
    assert.ok(texts.includes("$AVGO targeting 345+ on $AVGO"));
    assert.equal(texts.some((text) => text.includes("ENTRY")), false);
    assert.equal(texts.some((text) => text.includes("Odte")), false);
  });

  it("counts only the newest post from each author", () => {
    const cleaned = cleanStocktwitsPosts("AVGO", [
      post({
        body: "$AVGO calls are a buy before the breakout rally",
        createdMs: 1_000,
        userId: "1",
        userTag: "Bearish",
      }),
      post({
        body: "$AVGO still a long into the next squeeze higher",
        createdMs: 2_000,
        userId: "1",
        userTag: "Bullish",
      }),
    ]);
    assert.equal(cleaned.posts.length, 2);
    assert.equal(cleaned.distinctAuthors, 1);
    assert.equal(cleaned.posts.find((item) => item.createdMs === 2_000)?.countedInStats, true);
    assert.equal(cleaned.posts.find((item) => item.createdMs === 1_000)?.countedInStats, false);
    const summary = computeSocialSummary(
      "AVGO",
      cleaned.posts.map((item) => ({
        source: "stocktwits" as const,
        text: item.text,
        likes: item.likes,
        createdAt: new Date(item.createdMs).toISOString(),
        sentiment: item.sentiment,
        sentimentSource: item.sentimentSource,
        countedInStats: item.countedInStats,
      })),
      {
        fetchedCount: 2,
        duplicatesRemoved: 0,
        offTopicRemoved: 0,
        botRemoved: 0,
        distinctAuthors: cleaned.distinctAuthors,
        requestedLookbackHours: 6,
        coverageHours: 6,
      },
    );
    assert.equal(summary.bullishPct, 100);
    assert.equal(summary.bearishPct, 0);
    assert.equal(summary.distinctAuthors, 1);
  });

  it("removes promo, article, template, and brand-new prolific accounts", () => {
    const nowMs = Date.parse("2026-12-02T16:00:00Z");
    const fresh = [
      "$AVGO the custom silicon order book still looks durable into next year",
      "$AVGO hyperscaler budgets keep this name bid on every dip today",
      "$AVGO vmware cash flow covers the dividend and the buyback",
      "$AVGO networking attach rates are the quiet part of the print",
      "$AVGO software mix deserves a higher multiple than the chip cycle",
    ].map((body, index) =>
      post({
        body,
        userId: "newbie",
        username: "newbie",
        joinedAtMs: nowMs - 2 * 24 * 60 * 60 * 1000,
        createdMs: 10_000 + index,
      }),
    );
    const templates = [
      "$AVGO ai debt passed 500b this year, per reuters. seems custom silicon now rides on credit, not just orders",
      "$AVGO data center bond spreads widened, per reports. looks like equity still prices endless orders",
      "$AVGO hyperscaler capex near 800b this year, per reports. looks like outside sales still have to pay it back",
    ].map((body, index) =>
      post({
        body,
        userId: "wire",
        username: "openclassaction2",
        createdMs: 20_000 + index,
      }),
    );
    const cleaned = cleanStocktwitsPosts(
      "AVGO",
      [
        ...fresh,
        ...templates,
        post({
          body: "Trade Ideas $AVGO (delayed) still actionable - real time alerts free trial just click on profile",
          userId: "promo",
          createdMs: 30_000,
        }),
        post({
          body: "In $AVGO options today one trade stood out.\n\nSource: GTA Terminal from Global Traders Academy.\n\nRead the article for full details:\nhttps://globaltradersacademy.com/articles/broadcom",
          userId: "gta",
          username: "GTA_Terminal",
          createdMs: 31_000,
        }),
        post({
          body: "$AVGO still the best custom silicon story this quarter",
          userId: "human",
          userTag: "Bullish",
          createdMs: 32_000,
        }),
      ],
      { nowMs },
    );
    assert.equal(cleaned.botReasons.newAccount, 5);
    assert.equal(cleaned.botReasons.template, 3);
    assert.equal(cleaned.botReasons.promo, 1);
    assert.equal(cleaned.botReasons.article, 1);
    assert.equal(cleaned.botRemoved, 10);
    assert.equal(cleaned.posts.length, 1);
    assert.equal(cleaned.posts[0]?.username, "trader");
  });

  it("keeps two template-shaped posts when the author has not repeated the pattern", () => {
    const cleaned = cleanStocktwitsPosts("AVGO", [
      post({
        body: "$AVGO custom chip budget looks like it widened, per reports",
        userId: "wire",
        createdMs: 1,
      }),
      post({
        body: "$AVGO credit spreads look wider. seems the bill is shared, per reuters",
        userId: "wire",
        createdMs: 2,
      }),
    ]);
    assert.equal(cleaned.botReasons.template, 0);
    assert.equal(cleaned.posts.length, 2);
  });
});

describe("confidence and tagged sample", () => {
  it("lowers confidence when the fetch does not cover the lookback", () => {
    const mentions = Array.from({ length: 40 }, (_, index) =>
      mention(`post ${index}`, new Date(1_700_000_000_000 + index * 1000).toISOString()),
    );
    const summary = computeSocialSummary("NVDA", mentions, {
      fetchedCount: 300,
      duplicatesRemoved: 0,
      offTopicRemoved: 0,
      botRemoved: 0,
      requestedLookbackHours: 6,
      coverageHours: 0.2,
      truncated: true,
    });
    assert.equal(summary.confidence, "low");
    assert.equal(summary.overallSentiment, "insufficient data");
    assert.equal(summary.coverageNote, "Based on the most recent 12 minutes only.");
    assert.notEqual(summary.confidence, "high");
  });

  it("stays medium when coverage is only a quarter of the request", () => {
    const mentions = Array.from({ length: 40 }, (_, index) =>
      mention(`post ${index}`, new Date(1_700_000_000_000 + index * 1000).toISOString()),
    );
    const summary = computeSocialSummary("NVDA", mentions, {
      fetchedCount: 300,
      duplicatesRemoved: 0,
      offTopicRemoved: 0,
      botRemoved: 0,
      requestedLookbackHours: 6,
      coverageHours: 2,
    });
    assert.equal(summary.confidence, "medium");
  });

  it("marks a small tagged sample", () => {
    const summary = computeSocialSummary("HOOD", [
      {
        source: "stocktwits",
        text: "$HOOD",
        likes: 1,
        createdAt: "2026-12-02T15:00:00.000Z",
        sentiment: "bullish",
        sentimentSource: "user_tag",
        countedInStats: true,
      },
    ]);
    assert.equal(summary.taggedCount, 1);
    assert.equal(summary.taggedConfidence, "low");
    assert.equal(summary.taggedNote, "Too few tagged posts to read as a ratio.");
  });
});
