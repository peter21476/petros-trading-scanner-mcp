import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sharesFromFinnhubMetric } from "./finnhub.js";
import {
  applyPremarketFilters,
  parseMarketWatchPremarketHtml,
  premarketSourceIsValid,
} from "./marketwatch.js";

function row(
  symbol: string,
  price: string,
  volume: string,
  change: string,
  changePercent: string,
): string {
  return `<tr><td><a href="/investing/stock/${symbol.toLowerCase()}">${symbol}</a><style>.x{color:red}</style></td><td>${symbol} Inc.</td><td>${price}</td><td>${volume}</td><td>${change}</td><td>${changePercent}</td></tr>`;
}

function section(title: string, rows: string): string {
  return `<div><div><section><h4>${title}</h4></section></div><table><thead><tr><th>Symbol</th><th>Company Name</th><th>Price</th><th>Volume</th><th>Chg</th><th>Chg %</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

const html = [
  section(
    "Leaders",
    [
      row("GTLB", "$60.70", "333.0K", "13.12", "27.60%"),
      row("RKT", "$15.94", "999.3K", "0.87", "5.77%"),
      row("SHC", "$16.75", "8.1K", "0.69", "4.30%"),
      row("NVR", "$5943.80", "9", "203.20", "3.54%"),
      row("PINS", "$21.87", "84.4K", "0.58", "2.72%"),
      row("AMD", "$210.00", "1.2M", "4.20", "2.04%"),
    ].join(""),
  ),
  section(
    "Laggards",
    [
      row("MDB", "$293.70", "103.4K", "-42.30", "-12.59%"),
      row("CRDO", "$105.50", "513.2K", "-11.51", "-9.84%"),
      row("ALAB", "$205.94", "217.7K", "-20.40", "-9.01%"),
      row("MRVL", "$144.03", "1.48M", "-9.63", "-6.27%"),
      row("SNDK", "$88.73", "4.64M", "-5.14", "-5.48%"),
      row("NVDA", "$154.20", "4.27M", "-2.22", "-1.42%"),
    ].join(""),
  ),
  section(
    "Most Active",
    [
      row("SNDK", "$88.73", "4.64M", "-5.14", "-5.48%"),
      row("NVDA", "$154.20", "4.27M", "-2.22", "-1.42%"),
      row("AVGO", "$337.45", "1.02M", "-4.41", "-1.29%"),
      row("AMZN", "$264.47", "1.00M", "1.99", "0.76%"),
      row("MU", "$712.95", "992.2K", "-18.64", "-2.55%"),
      row("INTC", "$60.52", "1.70M", "-2.02", "-3.23%"),
    ].join(""),
  ),
].join("");

describe("MarketWatch premarket parser", () => {
  it("reads price, dollar change, and percent from their own columns", () => {
    const parsed = parseMarketWatchPremarketHtml(html);
    assert.equal(premarketSourceIsValid(parsed), true);
    const nvda = parsed.mostActive.find((item) => item.symbol === "NVDA");
    assert.ok(nvda);
    assert.equal(nvda.price, 154.2);
    assert.equal(nvda.change, -2.22);
    assert.equal(nvda.changePercent, -1.42);
    assert.notEqual(nvda.change, nvda.changePercent);
    assert.equal(parsed.leaders[0]?.symbol, "GTLB");
    assert.equal(parsed.laggards[0]?.symbol, "MDB");
    assert.notDeepEqual(
      parsed.leaders.map((item) => item.symbol),
      parsed.laggards.map((item) => item.symbol),
    );
  });

  it("reads a symbol stored in the row header instead of a data cell", () => {
    const rowHeader = `<tr><th scope="row"><a href="/investing/stock/nvda">NVDA</a></th><td>NVIDIA Corp.</td><td>$131.15</td><td>20.31M</td><td>-7.66</td><td>-5.52%</td></tr>`;
    const parsed = parseMarketWatchPremarketHtml(
      `<div><section><h4>Most Active</h4></section><table><thead><tr><th>Symbol</th><th>Company Name</th><th>Price</th><th>Volume</th><th>Chg</th><th>Chg %</th></tr></thead><tbody>${rowHeader}</tbody></table></div>`,
    );
    assert.equal(parsed.mostActive[0]?.symbol, "NVDA");
    assert.equal(parsed.mostActive[0]?.name, "NVIDIA Corp.");
    assert.equal(parsed.mostActive[0]?.price, 131.15);
    assert.equal(parsed.mostActive[0]?.change, -7.66);
    assert.equal(parsed.mostActive[0]?.changePercent, -5.52);
  });

  it("drops illiquid and extreme rows and keeps the three lists distinct", () => {
    const filtered = applyPremarketFilters(parseMarketWatchPremarketHtml(html), 20);
    assert.equal(filtered.leaders.some((item) => item.symbol === "NVR"), false);
    assert.ok(filtered.leaders.every((item) => (item.changePercent ?? 0) > 0 && item.price != null));
    assert.ok(filtered.laggards.every((item) => (item.changePercent ?? 0) < 0));
    assert.ok(filtered.dropped >= 1);
    assert.equal(
      filtered.dropped,
      filtered.dropReasons.price + filtered.dropReasons.volume + filtered.dropReasons.extremeMove,
    );
    assert.ok(filtered.dropReasons.volume >= 1);
    const flagged = applyPremarketFilters(
      {
        leaders: [
          {
            symbol: "THIN",
            name: "Thin Co",
            price: 4,
            volume: 10_000,
            change: 0.4,
            changePercent: 10,
          },
        ],
        laggards: filtered.laggards,
        mostActive: filtered.mostActive,
      },
      20,
    );
    const thinRow = flagged.leaders.find((item) => item.symbol === "THIN");
    assert.equal(thinRow?.thinLiquidity, true);
    assert.equal(thinRow?.avgDailyVolume, null);
    assert.equal(
      sharesFromFinnhubMetric({ "3MonthAverageTradingVolume": 12.4 }),
      12_400_000,
    );
    assert.equal(sharesFromFinnhubMetric(null), null);
    assert.notDeepEqual(
      filtered.leaders.map((item) => item.symbol),
      filtered.mostActive.map((item) => item.symbol),
    );
  });
});
