import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { A, world } from "./fake.ts";
const desk = await import("../src/desk.ts");
const orders = await import("../src/orders.ts");
const { makeTerms } = await import("../src/quote.ts");

console.log = () => {};
const errors: string[] = [];
console.error = (x: unknown) => { errors.push(String(x)); };
const now = world.chainNow;
const x8 = (n: number) => BigInt(Math.round(n * 1e8));
const terms = (over = {}): any => ({
  marketId: 1, isCall: true, goodUntil: now + 7 * 86400, minDuration: 3 * 86400 - 5 * 3600, premium: 25_000_000n, maxPayout: 125_000_000n, worstBreakEven: x8(1700), trigger: x8(1500), ...over,
});
const order = (over = {}) => ({ buyer: A(7), closed: false, filledAs: 0n, terms: terms(over) });
const sent = () => world.sent.map((s) => s.fn);

await desk.init();
await desk.refreshPrices();
await desk.refreshHistory();
await desk.hedge();
beforeEach(() => { world.sent.length = 0; world.waiting = []; orders.all.length = 0; errors.length = 0; });

test("an order is reached at its price or better", () => {
  assert.ok(orders.reached({ isCall: true, trigger: x8(100) }, 100));
  assert.ok(!orders.reached({ isCall: true, trigger: x8(100) }, 100.01));
  assert.ok(orders.reached({ isCall: false, trigger: x8(100) }, 100));
  assert.ok(!orders.reached({ isCall: false, trigger: x8(100) }, 99.99));
});

test("the strike is never on the wrong side of the price in the order", () => {
  for (const step of [1, 0.1, 0.01, 0.0001]) {
    for (let i = 0; i < 300; i++) {
      const trigger = 50 + Math.random() * 100;
      const t = { trigger: x8(trigger) };
      const spot = trigger * (1 - Math.random() * 0.01);
      const call = orders.strikeFor({ ...t, isCall: true }, spot, step);
      assert.ok(x8(call) <= x8(trigger) && spot - call <= step * 1.001, `${call} ${spot}`);
      const high = trigger * (1 + Math.random() * 0.01);
      const put = orders.strikeFor({ ...t, isCall: false }, high, step);
      assert.ok(x8(put) >= x8(trigger) && put - high <= step * 1.001, `${put} ${high}`);
    }
  }
});

test("only a price the contract takes is sent", () => {
  const t = makeTerms({ isCall: true, spot: 1500, vol: 0.5, budget: 25, expiry: now + 3 * 86400, now, strikeStep: 0.1, markup: 0.15 });
  assert.ok(orders.goodEnough(terms(), t, now));
  assert.ok(!orders.goodEnough(terms({ worstBreakEven: x8(1501) }), t, now));
  assert.ok(!orders.goodEnough(terms({ trigger: x8(1499.9) }), t, now));
  assert.ok(!orders.goodEnough(terms({ minDuration: 3 * 86400 }), t, now));
  assert.ok(!orders.goodEnough(terms({ premium: 26_000_000n }), t, now));
  assert.ok(!orders.goodEnough(terms({ maxPayout: 126_000_000n }), t, now));
});

test("fills what is reached, one in each market, and leaves the rest waiting", async () => {
  world.waiting = [order({ trigger: x8(1400) }), order(), order(), order({ minDuration: 12345 }), order({ isCall: false, trigger: x8(1500), worstBreakEven: x8(1300) })];
  await orders.refresh();
  await orders.fill();
  assert.deepEqual(errors, []);
  assert.deepEqual(world.sent.map((s) => [s.fn, s.args[0]]), [["fillOrder", 1n]]);
  await orders.fill();
  assert.deepEqual(world.sent.map((s) => s.args[0]), [1n, 2n]);
  await orders.fill();
  assert.deepEqual(world.sent.map((s) => s.args[0]), [1n, 2n, 4n]);
  await orders.fill();
  assert.equal(world.sent.length, 3);
  assert.deepEqual(orders.all.map((o) => orders.describe(o).status), Array(5).fill("waiting"), "until the network says so");
  world.waiting[1] = { ...order(), closed: true, filledAs: 9n };
  world.waiting[2] = { ...order(), closed: true };
  await orders.refresh();
  assert.deepEqual(orders.all.slice(1, 3).map(orders.describe).map((o) => [o.status, o.option, o.days, o.spend]), [["filled", "8", 3, 25], ["cancelled", null, 3, 25]]);
  const q = world.sent[0].args[1];
  assert.equal(q.buyer.toLowerCase(), A(7));
  assert.equal(q.premium, 25_000_000n);
  assert.equal(q.forOrder, 2n, "signed for this order only");
});

test("gives the money of an order that ran out back", async () => {
  world.waiting = [order({ goodUntil: now - 60, trigger: x8(1) })];
  await orders.refresh();
  await orders.fill();
  assert.deepEqual(sent(), ["cancelOrder"]);
});

test("a pile of orders that ran out does not hold anybody up", async () => {
  world.waiting = [...Array.from({ length: 40 }, () => order({ goodUntil: now - 60 })), order()];
  await orders.refresh();
  await orders.fill();
  assert.deepEqual(sent(), ["fillOrder", "cancelOrder"]);
});

test("an order cancelled while others are being filled is not tried", async () => {
  // Numbers that the tests above have not used, because those rest for a while.
  world.waiting = [...Array.from({ length: 50 }, () => ({ ...order(), closed: true })), order(), order({ marketId: 0, trigger: x8(1e6), worstBreakEven: x8(2e6) })];
  await orders.refresh();
  const pass = orders.fill();
  orders.all[51] = { ...orders.all[51], closed: true };
  await pass;
  assert.deepEqual(world.sent.map((s) => s.args[0]), [50n]);
});

test("the public cannot get a price that fills an order", async () => {
  const { quote } = await import("../src/offers.ts");
  const { quote: q } = await quote(new URLSearchParams({ market: "ETH", side: "up", days: "3", budget: "25", buyer: A(7), order: "0", forOrder: "1" }));
  assert.equal(q.forOrder, 0n);
});

test("exits follow the rule of the contract", () => {
  const e = { takeAt: 50, stopAt: 10, stopFloor: 5 };
  assert.deepEqual([50, 49.99, 10.01, 10, 5, 4.99].map((n) => orders.exitReached(e, n)), [true, false, false, true, true, false]);
  assert.ok(!orders.exitReached({ takeAt: 50, stopAt: 0, stopFloor: 0 }, 0.01));
  assert.ok(!orders.exitReached({ takeAt: 0, stopAt: 10, stopFloor: 5 }, 400));
});

test("a market that is full is not asked again and again", async () => {
  const { quote } = await import("../src/offers.ts");
  const max = desk.status.maxPerMarket;
  desk.status.maxPerMarket = 100;
  await assert.rejects(quote(new URLSearchParams({ market: "ETH", side: "up", days: "3", budget: "25", buyer: A(7) })), /sold out/);
  desk.status.maxPerMarket = max;
});

test("closes an option at its take profit, and never one without it", async () => {
  const t = makeTerms({ isCall: true, spot: 1500, vol: 0.5, budget: 25, expiry: now + 3 * 86400, now, strikeStep: 0.1, markup: 0.15 });
  const option = { buyer: A(7), marketId: 1, expiry: now + 3 * 86400, isCall: true, closed: false, phase: 0, strike: t.strike, size: t.size, premium: t.premium, maxPayout: t.maxPayout };
  world.options.push(option, option, option);
  world.exits = [[0n, 0n, 0n], [15_000_000n, 0n, 0n], [120_000_000n, 1_000_000n, 500_000n]];
  await desk.refreshDesk();
  await orders.closeReached();
  assert.deepEqual(errors, []);
  assert.deepEqual(world.sent.map((s) => [s.fn, s.args[0].id]), [["cashOut", 1n]]);
  assert.ok(world.sent[0].args[0].amount >= 15_000_000n);
  await orders.closeReached();
  assert.equal(world.sent.length, 1, "not twice before the list is read again");
  // A stop: only when the second look says the same, and never while the price sources disagree.
  world.exits[2] = [0n, 30_000_000n, 1_000_000n];
  await desk.refreshDesk();
  const m = desk.markets[1];
  const price = m.feed.price;
  const looks = async (closed: number, why: string) => { await orders.closeReached(); assert.equal(world.sent.length, closed, why); };
  await looks(1, "the first price");
  await looks(1, "the same price again");
  m.spotAt += 1;
  m.feed.price = price * 1.02;
  await looks(1, "the sources disagree");
  m.feed.price = price;
  await looks(1, "which starts it over");
  m.spotAt += 1;
  await looks(2, "a second price");
  m.spotAt -= 2;
  assert.ok(world.sent.every((s) => s.args[0].forExit));
  assert.deepEqual(world.sent.map((s) => s.args[0].id), [1n, 2n]);
});
