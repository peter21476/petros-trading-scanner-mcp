import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeSocialSummary } from "../services/socialSentiment.js";
import { simpleSocialSentiment } from "../utils/socialSentiment.js";
import type { SocialMention } from "../types/marketResearch.js";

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
      },
      {
        source: "stocktwits",
        text: "bearish dump",
        likes: 5,
        createdAt: new Date().toISOString(),
        sentiment: "bearish",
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

  it("returns minimal summary when no mentions", () => {
    const summary = computeSocialSummary("AMC", []);
    assert.equal(summary.totalMentions, 0);
    assert.equal(summary.overallSentiment, undefined);
  });
});
