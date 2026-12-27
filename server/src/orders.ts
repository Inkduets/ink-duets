import { ORDER_EARLY } from "./abi.ts";
import { desk as contract, message, pub, send } from "./chain.ts";
import * as cfg from "./config.ts";
import * as desk from "./desk.ts";
import { cashOut, quote, Refused } from "./offers.ts";

/** After every try: a good one shows up in the list by then, and a bad one cannot keep the others waiting. */
const REST = 60;
/** After a price that did not do. Short, because the next one may. */
const MISSED = 10;

export interface Terms { marketId: number; isCall: boolean; goodUntil: number; minDuration: number; premium: bigint; maxPayout: bigint; worstBreakEven: bigint; trigger: bigint }
export interface Order { id: number; buyer: `0x${string}`; closed: boolean; filledAs: bigint; terms: Terms }

/** Every order ever placed, by its number. */
export const all: Order[] = [];
const restUntil = new Map<string, number>();
const rest = (key: string, seconds = REST) => restUntil.set(key, Date.now() + seconds * 1000);
const resting = (key: string) => (restUntil.get(key) ?? 0) > Date.now();

export async function refresh() {
  const count = Number(await pub.readContract({ ...contract, functionName: "orderCount" }));
  const unknown = Array.from({ length: count }, (_, i) => i).filter((i) => !all[i]?.closed);
  const read = await Promise.all(unknown.map((i) => pub.readContract({ ...contract, functionName: "getOrder", args: [BigInt(i)] })));
  unknown.forEach((i, k) => { all[i] = { id: i, ...read[k] }; });
}

/** The length on sale that an order asks for, or null for one that was not made by this app. */
export const daysOf = (t: Pick<Terms, "minDuration">) => cfg.DAYS.find((d) => d * 86400 - ORDER_EARLY === t.minDuration) ?? null;

/** Whether the market has come to the price somebody waits for. */
export const reached = (t: Pick<Terms, "isCall" | "trigger">, spot: number) => (t.isCall ? spot <= Number(t.trigger) / 1e8 : spot >= Number(t.trigger) / 1e8);

/** The strike closest to the market that is not on the wrong side of the price in the order. */
export function strikeFor(t: Pick<Terms, "isCall" | "trigger">, spot: number, step: number): number {
  const at = (t.isCall ? Math.floor(spot / step + 1e-9) : Math.ceil(spot / step - 1e-9)) * step;
  return Number(at.toPrecision(12));
}

/** Whether the contract will take a price for an order. Checked here first, because a refusal costs time. */
export function goodEnough(t: Terms, q: { strike: bigint; size: bigint; premium: bigint; maxPayout: bigint; expiry: bigint }, now: number): boolean {
  const unit = (q.premium * 10n ** 20n + q.size - 1n) / q.size;
  return q.premium === t.premium && q.maxPayout >= t.maxPayout && Number(q.expiry) >= now + t.minDuration + 60
    && (t.isCall ? q.strike <= t.trigger && q.strike + unit <= t.worstBreakEven : q.strike >= t.trigger && q.strike >= t.worstBreakEven + unit);
}

/** Buys what people wait for once the price is there, and gives the money of orders that ran out back. */
export async function fill() {
  const busy = new Set<number>();
  const over = (o: Order) => desk.status.now > o.terms.goodUntil + 5;
  // A copy: the list grows while this waits for the network.
  for (const { id } of [...all]) {
    const o = all[id];
    if ( o.closed || over(o) || resting(`order ${o.id}`)) continue;
    const t = o.terms;
    try {
      const m = desk.markets[t.marketId];
      const days = daysOf(t);
      // One at a time in each market, so that the hedge can keep up.
      if (!m || !days || busy.has(m.id) || !desk.funded() || desk.notReady(m) || !reached(t, m.spot)) continue;
      const { quote: q, signature } = await quote(new URLSearchParams({
        market: m.symbol, side: t.isCall ? "up" : "down", days: String(days), budget: String(Number(t.premium) / 1e6), buyer: o.buyer,
        strike: String(strikeFor(t, m.spot, m.strikeStep)),
      }), { id: o.id, accepts: (terms) => goodEnough(t, terms, desk.status.now) });
      if (!signature) continue;
      busy.add(m.id);
      await send({ ...contract, functionName: "fillOrder", args: [BigInt(o.id), q, signature] });
      rest(`order ${o.id}`);
      console.log(`order ${o.id}: filled in ${m.symbol}`);
    } catch (e) {
      // Sold out, paused, closed for the night, not good enough yet: it simply keeps waiting.
      if (e instanceof Refused) {
        rest(`order ${o.id}`, MISSED);
        continue;
      }
      rest(`order ${o.id}`);
      console.error(`order ${o.id}: ${message(e)}`);
    }
  }
  // Only one of these each time, after the rest, so that a pile of them cannot hold anybody up.
  const late = all.find((o) => o && !o.closed && over(o) && !resting(`order ${o.id}`));
  if (!late) return;
  rest(`order ${late.id}`);
  try {
    await send({ ...contract, functionName: "cancelOrder", args: [BigInt(late.id)] });
    console.log(`order ${late.id}: ran out, money returned`);
  } catch (e) {
    console.error(`order ${late.id}: ${message(e)}`);
  }
}

/** Whether an amount is one the buyer wants an option closed at. The same rule as in the contract. */
export const exitReached = (e: desk.Exit, pays: number) => (e.takeAt > 0 && pays >= e.takeAt) || (pays <= e.stopAt && pays >= e.stopFloor);

/** Options at their stop, with the time of the price that first showed it. */
let stopping = new Map<string, number>();

/** Closes options that pay what their buyers chose. A stop needs two different prices in a row, so that one odd price cannot set it off. */
export async function closeReached() {
  const before = stopping;
  stopping = new Map();
  for (const o of desk.allOptions()) {
    if (o.closed || !o.exit || resting(`exit ${o.key}`)) continue;
    const m = desk.markets[o.marketId];
    if (desk.notReady(m) || desk.torn(m)) continue;
    const pays = desk.cashOutValue(o);
    if (pays === null || !exitReached(o.exit, pays)) continue;
    if (!(o.exit.takeAt > 0 && pays >= o.exit.takeAt)) {
      const since = before.get(o.key) ?? m.spotAt;
      stopping.set(o.key, since);
      if (m.spotAt <= since) continue;
    }
    try {
      const { offer, signature, value } = await cashOut(o.key, true);
      if (!exitReached(o.exit, value)) continue;
      await send({ ...contract, functionName: "cashOut", args: [offer, signature] });
      rest(`exit ${o.key}`);
      console.log(`option ${o.key}: closed by itself for $${value}`);
    } catch (e) {
      if (e instanceof Refused) continue;
      rest(`exit ${o.key}`);
      console.error(`exit ${o.key}: ${message(e)}`);
    }
  }
}

/** Plain numbers for the site. */
export function describe(o: Order) {
  const t = o.terms;
  return {
    id: o.id, market: desk.markets[t.marketId].symbol, up: t.isCall, spend: Number(t.premium) / 1e6, days: daysOf(t), trigger: Number(t.trigger) / 1e8,
    worstBreakEven: Number(t.worstBreakEven) / 1e8, goodUntil: t.goodUntil,
    status: !o.closed ? "waiting" : o.filledAs > 0n ? "filled" : "cancelled", option: o.filledAs > 0n ? String(o.filledAs - 1n) : null,
  };
}
