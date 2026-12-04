import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyFutures } from "../types/market.js";
import { flagStaleFutures } from "./futuresStale.js";

describe("futures stale prints", () => {
  it("keeps a flat Dow print and marks it stale when two other indexes moved", () => {
    const futures = emptyFutures();
    futures.nasdaq100 = { last: 21000, change: -120, changePercent: -0.55 };
    futures.sp500 = { last: 6000, change: -28, changePercent: -0.46 };
    futures.dow = { last: 51246, change: 0, changePercent: 0 };
    futures.russell2000 = { last: 2200, change: 4, changePercent: 0.18 };
    futures.crudeOil = { last: 70, change: 0.4, changePercent: 0.5 };
    futures.gold = { last: 2000, change: 2, changePercent: 0.1 };

    const warnings = flagStaleFutures(futures);
    assert.equal(futures.dow.stale, true);
    assert.equal(futures.dow.last, 51246);
    assert.equal(futures.dow.change, 0);
    assert.equal(futures.dow.changePercent, 0);
    assert.deepEqual(warnings, ["Dow futures change looks stale"]);
    assert.equal(futures.nasdaq100.stale, undefined);
    assert.equal(futures.russell2000.stale, undefined);
  });

  it("flags every flat index row once two other indexes have moved", () => {
    const futures = emptyFutures();
    futures.nasdaq100 = { last: 21000, change: -80, changePercent: -0.4 };
    futures.sp500 = { last: 6000, change: -20, changePercent: -0.35 };
    futures.dow = { last: 51246, change: 0, changePercent: 0 };
    futures.russell2000 = { last: 2200, change: 0, changePercent: 0 };

    const warnings = flagStaleFutures(futures);
    assert.equal(futures.dow.stale, true);
    assert.equal(futures.russell2000.stale, true);
    assert.ok(warnings.includes("Dow futures change looks stale"));
    assert.ok(warnings.includes("Russell 2000 futures change looks stale"));
  });

  it("does not flag a flat print when only one other index moved", () => {
    const futures = emptyFutures();
    futures.nasdaq100 = { last: 21000, change: -80, changePercent: -0.4 };
    futures.sp500 = { last: 6000, change: 1, changePercent: 0.02 };
    futures.dow = { last: 51246, change: 0, changePercent: 0 };
    futures.russell2000 = { last: 2200, change: 1, changePercent: 0.05 };

    const warnings = flagStaleFutures(futures);
    assert.equal(warnings.length, 0);
    assert.equal(futures.dow.stale, undefined);
  });
});
