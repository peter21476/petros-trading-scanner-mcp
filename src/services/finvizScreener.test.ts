import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFinvizQuoteFacts, parseFinvizScreenerHtml } from "./finviz.js";
import { premarketSourceIsValid } from "./marketwatch.js";

function row(symbol: string, price: string, change: string, volume: string): string {
  return `<div class="fv-table_row" data-row-key="${symbol}"><div class="fv-table_cell" data-column-id="ticker" data-ticker="${symbol}"><span>${symbol.slice(0, 1)}</span><span>${symbol}</span></div><div class="fv-table_cell" data-column-id="company">${symbol} Inc</div><div class="fv-table_cell" data-column-id="price">${price}</div><div class="fv-table_cell" data-column-id="change">${change}</div><div class="fv-table_cell" data-column-id="volume">${volume}</div></div>`;
}

describe("Finviz screener movers", () => {
  it("reads price and volume and keeps the three lists distinct", () => {
    const gainers = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"].map((symbol, index) =>
      row(symbol, `${20 + index}.50`, `${3 + index}.20%`, `${index + 1},200,000`),
    );
    const losers = ["GGG", "HHH", "III", "JJJ", "KKK", "LLL"].map((symbol, index) =>
      row(symbol, `${30 + index}.25`, `-${index + 1}.10%`, `${800 + index},000`),
    );
    const active = ["MMM", "NNN", "OOO", "PPP", "QQQ", "RRR"].map((symbol, index) =>
      row(symbol, `${40 + index}.00`, `${index % 2 === 0 ? "" : "-"}${index + 0.4}%`, `${9 - index},500,000`),
    );

    const leaders = parseFinvizScreenerHtml(gainers.join(""));
    const laggards = parseFinvizScreenerHtml(losers.join(""));
    const mostActive = parseFinvizScreenerHtml(active.join(""));

    assert.equal(leaders.length, 6);
    assert.equal(leaders[0]?.symbol, "AAA");
    assert.equal(leaders[0]?.price, 20.5);
    assert.equal(leaders[0]?.changePercent, 3.2);
    assert.equal(leaders[0]?.volume, 1_200_000);
    assert.ok(leaders.every((item) => item.price != null && item.volume != null));
    assert.equal(
      premarketSourceIsValid({ leaders, laggards, mostActive }),
      true,
    );
  });

  it("reads ATR percent and a real headline from a quote page", () => {
    const html = `
      <table>
        <tr><td><div class="snapshot-td-label">Price</div></td><td><div class="snapshot-td-content"><b>100.00</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">ATR (14)</div></td><td><div class="snapshot-td-content"><b>6.50</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">Volume</div></td><td><div class="snapshot-td-content"><b>1,250,000</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">Avg Volume</div></td><td><div class="snapshot-td-content"><b>12.40M</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">IPO</div></td><td><div class="snapshot-td-content"><b>Nov 20, 2026</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">Perf Week</div></td><td><div class="snapshot-td-content"><b>3.25%</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">Perf Month</div></td><td><div class="snapshot-td-content"><b>-1.10%</b></div></td></tr>
        <tr><td><div class="snapshot-td-label">SMA20</div></td><td><div class="snapshot-td-content"><b>90.00</b></div></td></tr>
      </table>
      <table class="news-table">
        <tr><td>Today 09:30AM</td><td><a class="tab-link-news">Apple raises its buyback authorization</a></td></tr>
        <tr><td>Dec-01-26 04:00PM</td><td><a class="tab-link-news">Older supply note</a></td></tr>
      </table>`;
    const facts = parseFinvizQuoteFacts(html, new Date("2026-12-04T16:00:00Z"));
    assert.equal(facts.atrPercent, 6.5);
    assert.equal(facts.volume, 1_250_000);
    assert.equal(facts.averageVolume, 12_400_000);
    assert.equal(facts.ipoDate, "2026-11-20");
    assert.equal(facts.fiveDayReturn, 3.25);
    assert.equal(facts.twentyDayReturn, -1.1);
    assert.equal(facts.priceVsMa20, 11.11);
    assert.equal(facts.articles.length, 2);
    assert.equal(facts.articles[0]?.headline, "Apple raises its buyback authorization");
    assert.ok(facts.articles[0]?.publishedAt);
  });
});
