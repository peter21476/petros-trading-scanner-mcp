import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  blackScholesPrice,
  generatePriceScenarios,
  normalCdf,
} from "../utils/blackScholes.js";

describe("blackScholes", () => {
  it("normalCdf(0) is 0.5", () => {
    assert.ok(Math.abs(normalCdf(0) - 0.5) < 0.001);
  });

  it("returns intrinsic value at expiration for calls", () => {
    assert.equal(blackScholesPrice(115, 110, 0, 0.05, 0.5, "call"), 5);
    assert.equal(blackScholesPrice(105, 110, 0, 0.05, 0.5, "call"), 0);
  });

  it("returns intrinsic value at expiration for puts", () => {
    assert.equal(blackScholesPrice(100, 110, 0, 0.05, 0.5, "put"), 10);
    assert.equal(blackScholesPrice(115, 110, 0, 0.05, 0.5, "put"), 0);
  });

  it("prices ATM call above zero with time remaining", () => {
    const price = blackScholesPrice(100, 100, 1, 0.05, 0.2, "call");
    assert.ok(price > 5 && price < 15);
  });

  it("auto-generates price scenarios from -20% to +20%", () => {
    const scenarios = generatePriceScenarios(100);
    assert.equal(scenarios.length, 9);
    assert.equal(scenarios[0], 80);
    assert.equal(scenarios.at(-1), 120);
  });
});
