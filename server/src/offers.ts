import { randomBytes } from "node:crypto";
import { isAddress, type Address } from "viem";
import { cappedGreeks, YEAR_SECONDS } from "../../engine/src/pricing.ts";
import { buyBackTypes, quoteTypes } from "./abi.ts";
import { expiryFor, reportsBetween } from "./calendar.ts";
import { config, quoter } from "./chain.ts";
import * as cfg from "./config.ts";
import * as desk from "./desk.ts";
import { makeTerms } from "./quote.ts";
import { sellable } from "./strikes.ts";

/** Longest an option may run in the contract, less a margin. */
export const MAX_RUN = 12 * 86400 - 3600;

// With real money only on a private copy of the network, for testing.
const allowUnhedged = process.env.ALLOW_UNHEDGED === "1" && (!cfg.REAL || new URL(config.rpcUrl).hostname === "127.0.0.1");
const { markets, status } = desk;
const domain = { name: "InkOptionsDesk", version: "1", chainId: cfg.CHAIN_ID, verifyingContract: config.desk } as const;

/** Says no, in words for the person asking. */
export class Refused extends Error {}

export function market(params: URLSearchParams) {
  const m = markets.find((m) => m.symbol === params.get("market") && !m.retired);
  if (!m) throw new Refused("Unknown market");
  return m;
}

type Terms = ReturnType<typeof makeTerms>;
/** For the server itself: the public can only get prices for buying directly. */
interface ForOrder { id: number; accepts: (t: Terms) => boolean }

/** A signed price for one purchase, or for filling one order. */
export async function quote(params: URLSearchParams, order?: ForOrder) {
  const m = market(params);
  const side = params.get("side");
  const budget = Number(params.get("budget"));
  const days = Number(params.get("days"));
  const buyer = params.get("buyer") ?? "";
  if (side !== "up" && side !== "down") throw new Refused("Pick up or down");
  if (!cfg.DAYS.includes(days)) throw new Refused(`Pick ${cfg.DAYS.join(", ")} days`);
  if (!(budget >= cfg.MIN_BUDGET && budget <= cfg.MAX_BUDGET)) {
    throw new Refused(`Spend between $${cfg.MIN_BUDGET} and $${cfg.MAX_BUDGET}`);
  }
  if (!isAddress(buyer)) throw new Refused("Connect a wallet first");
  if (status.paused || !m.open) throw new Refused("Sales are paused");
  const wait = desk.notReady(m);
  if (wait) throw new Refused(wait);
  const funded = desk.funded();
  if (funded && desk.torn(m)) throw new Refused("Price sources disagree right now, try again shortly");
  if (funded && !allowUnhedged && (m.hedgeError || desk.behind(m))) throw new Refused("Sales are paused while the protection on Nado catches up");
  const expiry = expiryFor(status.now, days, m.marketHours);
  if (!expiry || expiry - status.now > MAX_RUN) throw new Refused("The market is closed around then, pick another length");
  if (reportsBetween(m.reports, status.now, expiry)) throw new Refused(`${m.name} may report results before then, so bets on it are paused`);

  const strike = params.has("strike") ? Number(params.get("strike")) : undefined;
  const view = { spot: m.spot, vol: m.vol, now: status.now, expiry };
  if (strike !== undefined && !sellable(side === "up", strike, view)) throw new Refused("The market has moved away from this strike, pick another one");

  const terms = makeTerms({ isCall: side === "up", strike, spot: m.spot, vol: m.vol, budget, expiry, now: status.now, strikeStep: m.strikeStep, markup: m.markup });
  if (funded && Number(terms.maxPayout - terms.premium) / 1e6 > status.riskLeft) throw new Refused("Today's limit has been reached. Try a smaller amount, or come back later");
  if (funded && status.freeReserve + terms.premium < terms.maxPayout) throw new Refused("Sold out for now");
  if (funded && Number(terms.maxPayout) / 1e6 > desk.roomIn(m)) throw new Refused(`${m.name} is sold out for now`);
  if (order && !order.accepts(terms)) throw new Refused("Not good enough for this order");
  const { breakEven, capPrice, chance, ...rest } = terms;
  const q = {
    buyer: buyer as Address,
    marketId: BigInt(m.id),
    ...rest,
    deadline: BigInt(status.now + cfg.QUOTE_SECONDS),
    nonce: BigInt(`0x${randomBytes(16).toString("hex")}`),
    forOrder: order ? BigInt(order.id) + 1n : 0n,
  };
  // Nothing to pay winners with yet. Show what it would cost, but never sign it.
  const signature = funded ? await quoter.signTypedData({ domain, types: quoteTypes, primaryType: "Quote", message: q }) : null;
  const width = Math.abs(capPrice - Number(rest.strike) / 1e8);
  const greeks = cappedGreeks(side === "up" ? "call" : "put", m.spot, Number(rest.strike) / 1e8, width, (expiry - status.now) / YEAR_SECONDS, m.vol);
  return { quote: q, signature, closed: funded ? null : "Buying opens once the reserve is funded. Until then you can look around and bet against a friend.", spot: m.spot, vol: m.vol, breakEven, capPrice, chance, markup: m.markup, greeks };
}

/** A signed offer to close one option early. Only the server itself asks for one `forExit`, which anyone could send in. */
export async function cashOut(id: string | null, forExit = false) {
  const o = desk.allOptions().find((o) => o.key === id);
  if (!o) throw new Refused("Unknown option");
  if (o.closed) throw new Refused("This option is already closed");
  if (status.paused) throw new Refused("Cashing out is paused");
  const m = markets[o.marketId];
  const wait = desk.notReady(m);
  if (wait) throw new Refused(wait);
  if (desk.torn(m)) throw new Refused("Price sources disagree right now, try again shortly");
  const value = desk.cashOutValue(o);
  if (value === null) throw new Refused("This one can no longer be cashed out early");
  if (value - Number(o.premium) / 1e6 > status.buyBackLeft) {
    throw new Refused("Today's limit for cashing out with a profit has been reached. Try again later. It still pays out in full at the end");
  }
  const offer = { id: o.id, amount: BigInt(Math.round(value * 1e6)), deadline: BigInt(status.now + cfg.CASH_OUT_SECONDS), forExit };
  const signature = await quoter.signTypedData({ domain, types: buyBackTypes, primaryType: "BuyBack", message: offer });
  return { offer, signature, value };
}
