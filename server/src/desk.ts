import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData, toFunctionSelector, type Address } from "viem";
import { cappedGreeks, YEAR_SECONDS } from "../../engine/src/pricing.ts";
import { deskAbi, feedAbi, hubAbi, multicallAbi, nadoFeedAbi, oldDeskAbi } from "./abi.ts";
import { account, config, hedger, quoter, desk, message, MULTICALL, pub, push, send } from "./chain.ts";
import { challenges, type Challenge } from "./challenges.ts";
import * as cfg from "./config.ts";
import { ending, feedDue, marginEnd, recordDue, type Feed, type Why } from "./feeds.ts";
import { hedgeBehind, hedgeOrder, optionValue, targetPosition, type OpenOption } from "./hedge.ts";
import * as nado from "./nado.ts";
import { inForce, phaseOf, priceProof, type Round } from "./rounds.ts";

export interface Market extends cfg.MarketConfig {
  id: number;
  /** Settles options. */
  feed: Feed;
  /** Settles bets between people. Often the same feed. */
  betFeed: Feed;
  open: boolean;
  betsOpen: boolean;
  /** The oldest price the contract settles at, in seconds. */
  maxPriceAge: number;
  betMaxAge: number;
  spot: number;
  /** When Nado last updated `spot`, in seconds. Zero until it has: before that, `spot` is the feed's price. */
  spotAt: number;
  vol: number;
  volAt: number;
  hourly: nado.Candle[];
  /** What a long position on Nado pays per day, as a fraction. */
  funding: number | null;
  target: number;
  sold: number;
  position: number;
  hedgeError: string | null;
}

interface Tracked extends OpenOption {
  /** Unique across both contracts. */
  key: string;
  desk: Address;
  closed: boolean;
  /** Closed early by the buyer. */
  cashedOut: boolean;
  openedAt: number | null;
  settlementPrice: number | null;
  payout: number | null;
  phase: number;
  /** What its buyer set for closing it by itself, in dollars. */
  exit: Exit | null;
}
export interface Exit { takeAt: number; stopAt: number; stopFloor: number }

export const markets: Market[] = [];
/** Whether the replaced contract is of the first version, which kept the final prices itself and settles differently. */
let ancient = false;
/** One entry per options contract: the current one, then the one it replaced, for its open options and its history. */
const books = [config.desk, ...(config.oldDesk ? [config.oldDesk] : [])].map((address, i) => ({
  address,
  prefix: i === 0 ? "" : "old-",
  options: [] as Tracked[],
  opened: loadOpened(address),
}));
export const allOptions = () => books.flatMap((b) => b.options).sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
const feeds = new Map<Address, Feed>();
export const status = {
  now: 0, /** When we read that, by our own clock. */ seenAt: 0, paused: false, freeReserve: 0n, locked: 0n, usd: "0x" as Address,
  /** Dollars of risk that may still be sold today, and lost on early closes. */
  riskLeft: 0, buyBackLeft: 0, /** Most that all open options in one market may pay out together. */ maxPerMarket: 0,
};
let products: Map<number, nado.Product> | null = null;

const wall = () => Date.now() / 1000;
/** Whether Nado's price and the one we settle at are too far apart to act on. */
export const torn = (m: Market) => Math.abs(m.feed.price / m.spot - 1) > cfg.MAX_FEED_GAP;
export const fresh = (m: Market) => wall() - m.spotAt < cfg.MAX_SPOT_AGE;
/** Why no price should be signed for a market right now, or null when all is well. */
export function notReady(m: Market): string | null {
  if (wall() - status.now > cfg.MAX_CHAIN_LAG) return "The network is behind right now, try again shortly";
  if (!fresh(m) || wall() - m.volAt > cfg.MAX_VOL_AGE) return "Prices are not up to date, try again shortly";
  return null;
}

// The contract does not store when an option was bought, so remember when it was first seen.
function loadOpened(address: Address): Record<string, number> {
  try {
    return JSON.parse(readFileSync(openedFile(address), "utf8"));
  } catch (e: any) {
    // Only used to show how long ago something was bought, so never a reason not to start.
    if (e.code !== "ENOENT") console.error(`${openedFile(address).pathname}: ${message(e)}`);
    return {};
  }
}
function openedFile(address: Address) {
  return new URL(`../data/opened-${address}.json`, import.meta.url);
}

export const toRound = (r: readonly [bigint, bigint, bigint, bigint, bigint]): Round => ({
  id: r[0], price: r[1], observedAt: Number(r[2]), updatedAt: Number(r[3]),
});
/** Reads the rounds of one feed. */
export function reader(address: Address) {
  const feed = { address, abi: feedAbi } as const;
  return {
    latest: async () => toRound(await pub.readContract({ ...feed, functionName: "latestRoundData" })),
    get: async (id: bigint) => toRound(await pub.readContract({ ...feed, functionName: "getRoundData", args: [id] })),
  };
}

/** Reads the contracts. Needs the network but never Nado, so that payouts start whatever state Nado is in. */
export async function init() {
  const [chainId, usd, count, betCount, signer] = await Promise.all([
    pub.getChainId(),
    pub.readContract({ ...desk, functionName: "usd" }),
    pub.readContract({ ...desk, functionName: "marketCount" }),
    pub.readContract({ ...challenges, functionName: "marketCount" }),
    pub.readContract({ ...desk, functionName: "quoter" }),
  ]);
  if (chainId !== cfg.CHAIN_ID) throw new Error(`RPC_URL is not ${cfg.NETWORK.name}`);
  if (count !== betCount) throw new Error("the two contracts list different markets");
  if (signer !== quoter.address) throw new Error("QUOTER_KEY is not the key this contract accepts prices from");
  status.usd = usd;
  await Promise.all(
    cfg.MARKETS.slice(0, Number(count)).map(async (m, id) => {
      const [[feed, maxPriceAge, , , open], [betFeed, betMaxAge, betsOpen]] = await Promise.all([
        pub.readContract({ ...desk, functionName: "markets", args: [BigInt(id)] }),
        pub.readContract({ ...challenges, functionName: "markets", args: [BigInt(id)] }),
      ]);
      markets[id] = {
        ...m, id, open, betsOpen, feed: await track(feed), betFeed: await track(betFeed), maxPriceAge, betMaxAge,
        spot: 0, spotAt: 0, vol: cfg.MIN_VOL, volAt: 0, hourly: [], funding: null, target: 0, sold: 0, position: 0, hedgeError: "starting up",
      };
    }),
  );
  // A market priced from one product and settled on another would hand the reserve to whoever noticed first.
  await Promise.all(markets.flatMap((m) => [m.feed, m.betFeed].filter((f) => f.kind === "nado").map(async (f) => {
    const product = await pub.readContract({ address: f.address, abi: nadoFeedAbi, functionName: "productId" });
    if (product !== m.productId) throw new Error(`the contract's market ${m.id} follows product ${product} on Nado, not ${m.symbol}`);
  })));
  if (config.oldDesk) {
    // Old options are paid from the feeds listed here, so both contracts must agree on them.
    const code = await pub.getCode({ address: config.oldDesk });
    if (!code) throw new Error("there is no contract at OLD_DESK_ADDRESS");
    ancient = code.includes(toFunctionSelector("recordPrice(uint256,uint256,uint80)").slice(2));
    const old = { address: config.oldDesk, abi: ancient ? oldDeskAbi : deskAbi } as const;
    const listed = Number(await pub.readContract({ ...old, functionName: "marketCount" }));
    for (let id = 0; id < listed; id++) {
      const [feed] = await pub.readContract({ ...old, functionName: "markets", args: [BigInt(id)] } as any) as [Address];
      if (feed !== markets[id].feed.address) throw new Error(`the old contract uses another feed for ${markets[id].symbol}`);
    }
  }
  await refreshClock();
  await refreshDesk();
}

async function track(address: Address): Promise<Feed> {
  if (!feeds.has(address)) {
    const hub = await pub.readContract({ address, abi: feedAbi, functionName: "hub" }).catch(() => null);
    const nado = hub ? null : await pub.readContract({ address, abi: nadoFeedAbi, functionName: "nado" }).catch(() => null);
    feeds.set(address, { address, kind: hub ? "test" : nado ? "nado" : "chainlink", hub: hub && (await owned(hub)) ? hub : null, round: 0n, price: 0, at: 0 });
  }
  return feeds.get(address)!;
}

const owned = async (hub: Address) => (await pub.readContract({ address: hub, abi: hubAbi, functionName: "owner" })) === account.address;

/** The network's clock and its own price feeds. Payouts depend on this and nothing else. */
export async function refreshClock() {
  const tracked = [...feeds.values()];
  const [block, rounds, checks] = await Promise.all([
    pub.getBlock(),
    Promise.allSettled(tracked.map((f) => pub.readContract({ address: f.address, abi: feedAbi, functionName: "latestRoundData" }))),
    Promise.allSettled(tracked.map(async (f) => (f.kind === "nado" ? Number(await pub.readContract({ address: f.address, abi: nadoFeedAbi, functionName: "checkedAt" })) : 0))),
  ]);
  if (Number(block.timestamp) > status.now) Object.assign(status, { now: Number(block.timestamp), seenAt: wall() });
  tracked.forEach((f, i) => {
    const r = rounds[i];
    if (r.status === "fulfilled") Object.assign(f, { round: r.value[0], price: Number(r.value[1]) / 1e8, at: Number(r.value[3]) });
    const c = checks[i];
    if (c.status === "fulfilled") f.checkedAt = c.value;
  });
  // Until Nado answers, show the last price the network knows.
  for (const m of markets) if (!m.spotAt) m.spot = m.feed.price || m.betFeed.price;
}

export async function refreshPrices() {
  const prices = await nado.indexPrices(config.archive, markets.map((m) => m.productId));
  for (const m of markets) {
    const p = prices.get(m.productId);
    if (p && p.at >= m.spotAt) Object.assign(m, { spot: p.price, spotAt: p.at });
  }
}

export async function refreshFunding() {
  const rates = await nado.fundingRates(config.archive, markets.map((m) => m.productId));
  for (const m of markets) m.funding = rates.get(m.productId) ?? null;
}

/** Hourly prices and volatility, one market at a time so that Nado does not turn us away. */
export async function refreshHistory() {
  const failed: string[] = [];
  const queue = markets.map((m) => ({ m, last: false }));
  // Whatever fails goes to the back for a second try, so that a slow moment at the start does not hold a market back.
  for (const { m, last } of queue) {
    try {
      m.hourly = await nado.queued(() => nado.candles(config.archive, m.productId, 3600, nado.VOL_HOURS + 74));
      m.vol = Math.max(cfg.MIN_VOL, nado.recentVol(m.hourly, wall(), m.spotAt ? m.spot : undefined));
      m.volAt = wall();
    } catch (e) {
      if (!last) queue.push({ m, last: true });
      else failed.push(`${m.symbol} ${message(e)}`);
    }
  }
  if (failed.length) throw new Error(`${failed.length} markets failed, first ${failed[0]}`);
}

export async function refreshDesk() {
  const [paused, free, locked, limits, [risk, loss]] = await Promise.all([
    pub.readContract({ ...desk, functionName: "paused" }),
    pub.readContract({ ...desk, functionName: "freeReserve" }),
    pub.readContract({ ...desk, functionName: "locked" }),
    pub.readContract({ ...desk, functionName: "limits" }),
    pub.readContract({ ...desk, functionName: "dailyUse" }),
  ]);
  Object.assign(status, { paused, freeReserve: free, locked, riskLeft: Number(limits[6] - risk) / 1e6, buyBackLeft: Number(limits[7] - loss) / 1e6, maxPerMarket: Number(limits[5]) / 1e6 });
  for (const done of await Promise.allSettled(books.map(refreshBook))) if (done.status === "rejected") throw done.reason;
}

async function refreshBook(book: (typeof books)[number]) {
  const desk = { address: book.address, abi: deskAbi } as const;
  const old = ancient && book.address === config.oldDesk ? ({ address: book.address, abi: oldDeskAbi } as const) : null;
  const { options, opened } = book;
  const count = await pub.readContract({ ...desk, functionName: "optionCount" });
  const unfinished = Array.from({ length: Number(count) }, (_, i) => i).filter((i) => !options[i]?.closed);
  let added = false;
  await Promise.all(
    unfinished.map(async (i) => {
      const o = old
        ? { ...(await pub.readContract({ ...old, functionName: "getOption", args: [BigInt(i)] })), phase: 0 }
        : await pub.readContract({ ...desk, functionName: "getOption", args: [BigInt(i)] });
      let settlementPrice: number | null = null;
      let payout: number | null = null;
      let cashedOut = false;
      let exit: Exit | null = null;
      if (!o.closed && book.address === config.desk) {
        const [takeAt, stopAt, stopFloor] = (await pub.readContract({ ...desk, functionName: "exits", args: [BigInt(i)] })).map((n) => Number(n) / 1e6);
        if (takeAt || stopAt) exit = { takeAt, stopAt, stopFloor };
      }
      if (o.closed && !old) {
        const paid = await pub.readContract({ ...desk, functionName: "cashedOut", args: [BigInt(i)] });
        cashedOut = paid > 0n;
        if (cashedOut) payout = Number(paid) / 1e6;
      }
      if (o.closed && !cashedOut) {
        const price = old
          ? await pub.readContract({ ...old, functionName: "settlementPrice", args: [BigInt(o.marketId), BigInt(o.expiry)] })
          : await pub.readContract({ ...desk, functionName: "settlementPrice", args: [BigInt(i)] });
        if (price > 0n) {
          settlementPrice = Number(price) / 1e8;
          payout = Number(await pub.readContract({ ...desk, functionName: "payoutAt", args: [BigInt(i), price] })) / 1e6;
        } else payout = Number(o.premium) / 1e6;
      } else if (!o.closed && opened[i] === undefined && status.now > 0) {
        opened[i] = status.now;
        added = true;
      }
      options[i] = { ...o, id: BigInt(i), key: `${book.prefix}${i}`, desk: book.address, cashedOut, openedAt: opened[i] ?? null, settlementPrice, payout, exit };
    }),
  );
  if (added) {
    mkdirSync(new URL(".", openedFile(book.address)), { recursive: true });
    // Written beside it first, so that a crash cannot leave half a file.
    const next = new URL(`${openedFile(book.address).href}.new`);
    writeFileSync(next, JSON.stringify(opened));
    renameSync(next, openedFile(book.address));
  }
}

/** Keeps test feeds close to the market. Chainlink feeds look after themselves. */
export async function publishTestFeeds(bets: Challenge[]) {
  const waiting = allOptions().filter((o) => !o.closed && o.desk === config.oldDesk);
  // An old price must never decide a bet, so without a new one nothing is published.
  const due = markets.filter((m) => fresh(m) && (!m.retired || waiting.some((o) => o.marketId === m.id))).flatMap((m) =>
    [...new Set([m.feed, m.betFeed])]
      .filter((f) => {
        const forOptions = f === m.feed;
        const ends = forOptions ? waiting.filter((o) => o.marketId === m.id).map((o) => o.expiry) : [];
        return f.hub && feedDue(f, m.spot, status.now, forOptions, ends, f === m.betFeed ? bets.filter((b) => b.marketId === m.id) : []);
      })
      .map((f) => ({ ...f, spot: m.spot })),
  );
  for (const hub of new Set(due.map((f) => f.hub!))) {
    const mine = due.filter((f) => f.hub === hub);
    const args = [mine.map((f) => f.address), mine.map((f) => BigInt(Math.round(f.spot * 1e8)))];
    await send({ address: hub, abi: hubAbi, functionName: "publish", args });
  }
}

/** What may still be promised to buyers in one market, in dollars. */
export const roomIn = (m: Market) => status.maxPerMarket - allOptions().filter((o) => !o.closed && o.desk === config.desk && o.marketId === m.id).reduce((sum, o) => sum + Number(o.maxPayout) / 1e6, 0);

/** Whether the reserve could ever cover the smallest option. Until it can, prices are shown but nothing is sold. */
export const funded = () => Number(status.freeReserve + status.locked) / 1e6 >= cfg.MIN_BUDGET * (cfg.PAYOUT_MULTIPLE - 1);

/** The markets whose results depend on a feed, and when. */
const endsOn = (m: Market, bets: Challenge[]) => ({
  options: allOptions().filter((o) => !o.closed && o.marketId === m.id).map((o) => o.expiry),
  bets: bets.flatMap((b) => (b.marketId === m.id && b.status === "live" ? [b.endsAt!] : [])),
});

const recordCall = encodeFunctionData({ abi: nadoFeedAbi, functionName: "record" });
const records = (feeds: Iterable<Address>) =>
  ({ address: MULTICALL, abi: multicallAbi, functionName: "aggregate3", args: [[...feeds].map((target) => ({ target, allowFailure: true, callData: recordCall }))] }) as const;
/** Set by hand. The estimate for calls that may fail is too low, and the copies are then paid for but not made. */
const recordGas = (count: number) => 80_000n + 200_000n * BigInt(count);

/** Copies Nado's prices to the network when something depends on them. Anyone may do this, we just do it first. */
export async function recordNadoPrices(bets: Challenge[]) {
  const due = new Map<Feed, Why>();
  const rank = { look: 3, copy: 2, start: 1 };
  const add = (f: Feed, why: Why | null) => { if (f.kind === "nado" && why && rank[why] > (due.has(f) ? rank[due.get(f)!] : 0)) due.set(f, why); };
  for (const m of markets) {
    if (!m.spotAt) continue;
    const ends = endsOn(m, bets);
    add(m.feed, recordDue(m.feed, m.spot, status.now, m.open && !status.paused && funded(), ends.options, []));
    add(m.betFeed, recordDue(m.betFeed, m.spot, status.now, false, ends.bets, bets.filter((b) => b.marketId === m.id)));
  }
  if (!due.size) return;
  const wanted = [...due];
  // Each copy, and right after it the price that is then the latest.
  const call = records(wanted.map(([f]) => f.address));
  const latest = encodeFunctionData({ abi: feedAbi, functionName: "latestRoundData" });
  const { result: both } = await pub.simulateContract({ ...call, args: [call.args[0].flatMap((c) => [c, { ...c, callData: latest }])], account });
  const result = both.filter((_, i) => i % 2 === 0);
  const changed = (i: number) => Number(decodeFunctionResult({ abi: feedAbi, functionName: "latestRoundData", data: both[2 * i + 1].returnData })[1]) / 1e8 !== wanted[i][0].price;
  // A look at a price that has not changed makes no new round, and is only paid for when somebody needs it.
  const good = wanted.filter(([f, why], i) => result[i].success && (why === "look" || (BigInt(result[i].returnData) > f.round && (why === "copy" || changed(i)))));
  if (good.length) await send({ ...records(good.map(([f]) => f.address)), gas: recordGas(good.length) });
  const refused = result.filter((r) => !r.success).length;
  if (refused) throw new Error(`Nado gave no new price for ${refused} of ${wanted.length} markets`);
}

/**
 * In the last seconds before something ends, copies the price every second without waiting for the one before.
 * Otherwise the last copy would be made by whoever gains from it. The same goes for the margin before a bet starts: a
 * price written inside it must be copied inside it.
 */
export async function recordLastSeconds(bets: Challenge[]) {
  const now = status.now + (wall() - status.seenAt);
  const last = new Set<Address>();
  const margins = (m: Market) => bets.filter((b) => b.marketId === m.id && b.status === "starting").map(marginEnd);
  for (const m of markets) {
    const ends = endsOn(m, bets);
    if (m.feed.kind === "nado" && ending(now, ends.options)) last.add(m.feed.address);
    if (m.betFeed.kind === "nado" && ending(now, [...ends.bets, ...margins(m)])) last.add(m.betFeed.address);
  }
  if (last.size) await push({ ...records(last), gas: recordGas(last.size) });
}

/** Whether the position on Nado is too far from what was sold, counting sales since the last look. */
export function behind(m: Market): boolean {
  const open = allOptions().filter((o) => !o.closed && o.marketId === m.id);
  const { units, notional } = targetPosition(open, m.spot, m.vol, status.now);
  return hedgeBehind({ target: units, notional, position: m.position, spot: m.spot, allowed: cfg.MAX_HEDGE_GAP });
}

export async function hedge() {
  let held: Map<number, bigint> | null = null;
  let failure = "the hedge account has no funds yet";
  try {
    products ??= await nado.products(config.gateway);
    held = await nado.positions(config.gateway, hedger.address);
  } catch (e) {
    failure = message(e);
  }
  for (const m of markets) {
    const was = m.hedgeError;
    measure(m);
    m.hedgeError = held ? await hedgeOne(m, held.get(m.productId) ?? 0n).catch(message) : failure;
    if (m.hedgeError !== was && was !== "starting up") console.error(`hedge ${m.symbol}: ${m.hedgeError ?? "working again"}`);
  }
}

/** What was sold and what should be held against it, known even while Nado is not answering. */
function measure(m: Market) {
  const open = allOptions().filter((o) => !o.closed && o.marketId === m.id);
  const { units, notional } = targetPosition(open, m.spot, m.vol, status.now);
  Object.assign(m, { target: units, sold: notional });
  return { units, notional };
}

/** Brings one market's position in line. Returns what is wrong, or null. */
async function hedgeOne(m: Market, position: bigint): Promise<string | null> {
  m.position = Number(position) / 1e18;
  const { units, notional } = measure(m);
  if (!fresh(m) || !m.volAt) return "waiting for a fresh price"; // never trade on an old one
  const info = products!.get(m.productId);
  if (!info) return "Nado does not list this market";
  const order = (held: bigint) => hedgeOrder({ target: units, notional, position: held, spot: m.spot, ...info });
  const amount = order(position);
  if (amount === 0n) return null;
  const limit = m.spot * (amount > 0n ? 1 + cfg.HEDGE_SLIPPAGE : 1 - cfg.HEDGE_SLIPPAGE);
  await nado.placeOrder(config.gateway, hedger, m.productId, nado.buildOrder({ owner: hedger.address, amount, limit, priceIncrement: info.priceIncrement, now: Date.now() }));
  const after = (await nado.positions(config.gateway, hedger.address))?.get(m.productId) ?? 0n;
  console.log(`hedge ${m.symbol}: ordered ${Number(amount) / 1e18}, position ${m.position} -> ${Number(after) / 1e18}`);
  m.position = Number(after) / 1e18;
  if (after === position) return "order did not fill within the price limit";
  return order(after) === 0n ? null : "only part of the order was filled";
}

export async function settleExpired() {
  for (const o of allOptions()) {
    if (o.closed || o.expiry >= status.now) continue;
    try {
      await settleOne(o);
    } catch (e) {
      console.error(`option ${o.key}: ${message(e)}`);
    }
  }
}

async function settleOne(o: Tracked) {
  if (ancient && o.desk === config.oldDesk) return settleOld(o);
  const m = markets[o.marketId];
  const feed = reader(m.feed.address);
  const { rounds, price } = await priceProof(o.phase, o.expiry, m.maxPriceAge, await feed.latest(), feed.get);
  if (price === null && status.now <= o.expiry + cfg.REFUND_WAIT) return;
  // The contract checks the proof too, and only refunds when there really is no price.
  await send({ ...desk, address: o.desk, functionName: price === null ? "refund" : "settle", args: [o.id, rounds] });
  console.log(price === null ? `refunded option ${o.key}` : `settled option ${o.key} at ${Number(price) / 1e8}`);
}

/** The replaced contract wants the price recorded first, and proof that a later one exists. */
async function settleOld(o: Tracked) {
  const old = { address: o.desk, abi: oldDeskAbi } as const;
  const key = [BigInt(o.marketId), BigInt(o.expiry)] as const;
  if ((await pub.readContract({ ...old, functionName: "settlementPrice", args: key })) === 0n) {
    const feed = reader(markets[o.marketId].feed.address);
    const latest = await feed.latest();
    if (latest.updatedAt <= o.expiry) return; // the feed has not published since
    try {
      await send({ ...old, functionName: "recordPrice", args: [...key, await inForce(phaseOf(latest.id), o.expiry, latest, feed.get)] });
    } catch (e) {
      if (status.now <= o.expiry + 7 * 86400) throw e;
      await send({ ...old, functionName: "refund", args: [o.id] });
      return void console.log(`refunded option ${o.key}`);
    }
  }
  await send({ ...old, functionName: "settle", args: [o.id] });
  console.log(`settled option ${o.key}`);
}

/** What we pay, in dollars, to close an option now. Null when it cannot be closed early. */
export function cashOutValue(o: Tracked): number | null {
  if (o.closed || o.desk !== config.desk || status.paused || o.expiry - status.now < cfg.CASH_OUT_STOP) return null;
  const m = markets[o.marketId];
  if (phaseOf(m.feed.round) !== o.phase) return null; // the contract refuses after a change of feed
  const cents = Math.floor(optionValue(o, m.spot, m.vol, status.now) * (1 - cfg.CASH_OUT_FEE) * 100);
  return cents > 0 ? cents / 100 : null;
}

/** Plain numbers for the site. */
export function describe(o: Tracked) {
  const m = markets[o.marketId];
  const size = Number(o.size) / 1e18;
  const strike = Number(o.strike) / 1e8;
  const cost = Number(o.premium) / 1e6;
  const max = Number(o.maxPayout) / 1e6;
  const sign = o.isCall ? 1 : -1;
  const live = !o.closed && o.expiry > status.now && m.volAt > 0;
  const greeks = live ? cappedGreeks(o.isCall ? "call" : "put", m.spot, strike, max / size, (o.expiry - status.now) / YEAR_SECONDS, m.vol) : null;
  return {
    id: o.key, buyer: o.buyer, market: m.symbol, up: o.isCall, strike, size, cost, max,
    breakEven: strike + (sign * cost) / size, capPrice: strike + (sign * max) / size,
    expiry: o.expiry, openedAt: o.openedAt, closed: o.closed, settlementPrice: o.settlementPrice, payout: o.payout,
    cashedOut: o.cashedOut, cashOut: cashOutValue(o), exit: o.exit,
    value: o.closed ? null : optionValue(o, m.spot, m.vol, status.now), greeks,
  };
}
