import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { makeTerms } from "../../server/src/quote.ts";

beforeEach(() => { process.env.DUETS_HOME = join(mkdtempSync(join(tmpdir(), "duets-")), "home"); });
const home = await import("../src/home.ts");
const { checkQuote, priceAt, worth } = await import("../src/duets.ts");
const HOUR = 3_600_000;

test("starts in practice mode with small limits", () => {
  assert.deepEqual(home.settings(), { mode: "practice", perBet: 5, perDay: 20 });
});

test("keeps the key private and never replaces it", () => {
  const address = home.makeKey();
  assert.equal(statSync(join(home.folder(), "key")).mode & 0o777, 0o600);
  assert.equal(home.makeKey(), address);
});

test("limits hold for one bet and for 24 hours, apart for practice and real", () => {
  const s = { mode: "real", perBet: 5, perDay: 12 } as const;
  const now = Date.now();
  assert.throws(() => home.checkLimits(5.01, s, now), /one bet/);
  home.count(5, "real", now - 23 * HOUR);
  home.count(5, "practice", now);
  const undo = home.count(5, "real", now);
  assert.throws(() => home.checkLimits(5, s, now), /24 hours/);
  home.checkLimits(2, s, now);
  home.checkLimits(5, s, now + 2 * HOUR); // the first one is a day old by then
  undo();
  home.checkLimits(5, s, now);
});

test("nothing is bought on settings that cannot be read", () => {
  home.makeKey();
  writeFileSync(join(home.folder(), "settings.json"), "{");
  assert.throws(() => home.settings(), /cannot be read/);
  writeFileSync(join(home.folder(), "settings.json"), JSON.stringify({ mode: "real", perBet: "lots" }));
  assert.throws(() => home.settings(), /make no sense/);
  writeFileSync(join(home.folder(), "spending.json"), "oops");
  assert.throws(() => home.checkLimits(5, { mode: "real", perBet: 5, perDay: 20 }), /cannot be read/);
});

test("one purchase at a time, and a lock left by a crash is cleared", async () => {
  await home.alone(async () => { await assert.rejects(home.alone(async () => 1), /already being bought/); });
  assert.equal(await home.alone(async () => 2), 2);
  const lock = join(home.folder(), "busy");
  mkdirSync(lock);
  await assert.rejects(home.alone(async () => 3), /already being bought/);
  utimesSync(lock, new Date(0), new Date(0));
  assert.equal(await home.alone(async () => 4), 4);
});

const buyer = "0x00000000000000000000000000000000000000A1" as const;
const now = 1_800_000_000;
const expiry = now + 3 * 86400;
const t = makeTerms({ isCall: true, spot: 50_000, vol: 0.5, budget: 5, expiry, now, strikeStep: 1, markup: 0.15 });
const { breakEven, capPrice, chance, ...terms } = t;
const signed = (over = {}) => ({ quote: { buyer, marketId: "0", deadline: String(now + 45), nonce: "7", forOrder: "0", ...terms, ...over }, signature: "0x12" as const, closed: null });
const want = { buyer, marketId: 0, up: true, strike: 50_000, spend: 5, expiry, worst: breakEven * 1.005, now };

test("accepts the offer that was asked for", () => {
  assert.ok(Math.abs(checkQuote(signed(), want).breakEven - breakEven) < 0.01);
});

test("refuses an offer that differs in anything", () => {
  const bad = { buyer: "0x00000000000000000000000000000000000000A2", marketId: "1", isCall: false, strike: terms.strike * 2n, premium: 50_000_000n, maxPayout: 5_000_000n, size: 0n, forOrder: 1n, deadline: String(now + 86400) };
  for (const [k, v] of Object.entries(bad)) assert.throws(() => checkQuote(signed({ [k]: v }), want), /not what was asked/, k);
  assert.throws(() => checkQuote(signed({ expiry: BigInt(expiry + 86400) }), want), /end time/);
  // The same money for half as much.
  assert.throws(() => checkQuote(signed({ size: terms.size / 2n }), want), /price moved/);
  assert.throws(() => checkQuote({ ...signed(), signature: null, closed: "Closed for now" }, want), /Closed for now/);
});

test("practice bets are worth what the real ones would pay", () => {
  const bet = (up: boolean) => ({ id: "p1", market: "BTC", up, strike: 100, units: 0.5, cost: 5, max: 25, expiry, openedAt: now, payout: null, closedEarly: false });
  assert.equal(worth(bet(true), 120, 0, expiry), 10);
  assert.equal(worth(bet(true), 900, 0, expiry), 25);
  assert.equal(worth(bet(true), 99, 0, expiry), 0);
  assert.equal(worth(bet(false), 90, 0, expiry), 5);
  const early = worth(bet(true), 100, 0.5, now);
  assert.ok(early > 0 && early < 25);
});

test("the final price is the last one before the end, or none at all", () => {
  const candles = [[0, 1, 1, 1, 10], [60, 1, 1, 1, 11], [120, 1, 1, 1, 12]];
  assert.equal(priceAt(candles, 125, 60), 11);
  assert.equal(priceAt(candles, 180, 60), 12);
  assert.equal(priceAt(candles, 30, 60), null);
  assert.equal(priceAt(candles, 9999, 60), null, "not one from long before");
});

test("the page for agents names the contracts that the tool pays", () => {
  const page = readFileSync(new URL("../../web/public/skill.md", import.meta.url), "utf8");
  const code = readFileSync(new URL("../src/duets.ts", import.meta.url), "utf8");
  for (const a of code.match(/0x[0-9a-fA-F]{40}/g)!) assert.ok(page.includes(a), a);
});
