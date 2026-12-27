import { createPublicClient, createWalletClient, defineChain, formatEther, http, isAddress, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { cappedPrice, YEAR_SECONDS } from "../../engine/src/pricing.ts";
import { deskAbi, settled } from "../../server/src/abi.ts";
import * as home from "./home.ts";
import { Plain, type PracticeBet } from "./home.ts";

/**
 * Written here instead of asked from the site, so that nobody who takes over the site can make an agent
 * pay another contract.
 */
const LIVE = {
  site: "https://inkduets.xyz", rpc: "https://rpc-gel.inkonchain.com", desk: "0x5FDb145d7b36f2FFC34D4c5E716cc430a6592a2d" as Address,
  usd: "0x0200C29006150606B650577BBE7B6248F58470c1" as Address,
};
/** For trying it on a private copy of the network. Only ever on this computer. */
function place(): typeof LIVE {
  if (!process.env.DUETS_TEST) return LIVE;
  const t = { ...LIVE, ...JSON.parse(process.env.DUETS_TEST) };
  if (![t.site, t.rpc].every((u) => new URL(u).hostname === "127.0.0.1")) throw new Plain("DUETS_TEST only works with addresses on 127.0.0.1.");
  return t;
}
const net = place();
const PAYOUT_MULTIPLE = 5;
const CLOSING_FEE = 0.03;
/** How much further away the breakeven may be than the one that was agreed to. */
const SLIP = 0.005;

const chain = defineChain({ id: 57073, name: "Ink", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [net.rpc] } } });
const pub = createPublicClient({ chain, transport: http(), pollingInterval: 1000 });
const usdAbi = parseAbi([
  "function approve(address, uint256) returns (bool)", "function allowance(address, address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)", "function transfer(address, uint256) returns (bool)",
]);

interface Side { ask: number | null; bid: number; breakEven: number; capPrice: number; delta: number }
interface Length { days: number; expiry: number | null; closed: string | null; rows: { strike: number; call: Side | null; put: Side | null }[] }
interface State {
  now: number; desk: Address; paused: boolean; funded: boolean; days: number[]; minBudget: number; maxBudget: number; cashOutStop: number;
  markets: { id: number; symbol: string; name: string; group: string; open: boolean; stale: boolean; spot: number; vol: number; change: number; high: number; low: number }[];
}
interface Option {
  id: string; buyer: string; market: string; up: boolean; strike: number; size: number; cost: number; max: number; breakEven: number; capPrice: number;
  expiry: number; closed: boolean; cashedOut: boolean; settlementPrice: number | null; payout: number | null; value: number | null; cashOut: number | null;
}
export interface Wish { market: string; direction: "up" | "down"; days: number; spend: number; strike?: number }

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${net.site}/api/${path}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  const body: any = await res?.json().catch(() => null);
  if (!res || body === null) throw new Plain("Duets is not answering. Try again in a minute.");
  if (!res.ok) throw new Plain(body.error ?? "Duets refused that.");
  return body;
}

const date = (seconds: number) => new Date(seconds * 1000).toISOString();
const round = (n: number, digits = 2) => Number(n.toFixed(digits));
/** Enough digits for a coin worth a fraction of a cent and for Bitcoin. */
const priced = (n: number) => Number(n.toPrecision(7));

/** Why nothing real can be bought right now, or null. */
const closedNow = (s: State) => (s.paused ? "Sales are paused right now. Prices and practice still work." : !s.funded ? "Nothing is being sold right now, because the reserve is empty. Prices and practice still work." : null);

function find(s: State, symbol: string) {
  const m = s.markets.find((m) => m.symbol === symbol.trim().toUpperCase());
  if (!m) throw new Plain(`There is no market called ${symbol}. Pick one of ${s.markets.map((m) => m.symbol).join(", ")}.`);
  return m;
}

export async function markets() {
  const s = await api<State>("state");
  return {
    mode: home.settings().mode, sales: closedNow(s) ?? "Open", days: s.days, smallestSpend: s.minBudget, largestSpend: s.maxBudget,
    markets: s.markets.map((m) => ({
      symbol: m.symbol, name: m.name, group: m.group, price: priced(m.spot), change24h: `${round(m.change * 100)}%`, high24h: priced(m.high), low24h: priced(m.low),
      yearlyVolatility: `${round(m.vol * 100, 1)}%`, available: m.open && !m.stale,
    })),
  };
}

/** The option that fits a wish best, from the ones on sale. */
export async function look(w: Wish) {
  const s = await api<State>("state");
  const m = find(s, w.market);
  if (!s.days.includes(w.days)) throw new Plain(`Pick one of ${s.days.join(", ")} days.`);
  if (!(w.spend >= s.minBudget && w.spend <= s.maxBudget)) throw new Plain(`Spend between $${s.minBudget} and $${s.maxBudget}.`);
  if (Math.abs(w.spend * 100 - Math.round(w.spend * 100)) > 1e-6) throw new Plain("Spend whole cents.");
  const length = (await api<Length[]>(`chain?market=${m.symbol}`)).find((l) => l.days === w.days);
  const side = w.direction === "up" ? "call" : "put";
  const sold = (length?.rows ?? []).flatMap((r) => (r[side]?.ask ? [{ strike: r.strike, ...r[side]!, ask: r[side]!.ask! }] : []));
  if (!length?.expiry || length.closed || !sold.length) throw new Plain(length?.closed ?? "Nothing is on sale for that length right now.");
  const wanted = w.strike ?? m.spot;
  const best = sold.reduce((a, b) => (Math.abs(b.strike - wanted) < Math.abs(a.strike - wanted) ? b : a));
  if (w.strike !== undefined && Math.abs(best.strike / w.strike - 1) > 1e-9) throw new Plain(`That strike is not on sale. Pick one of ${sold.map((o) => o.strike).join(", ")}.`);
  return { state: s, market: m, expiry: length.expiry, option: best, strikes: sold.map((o) => o.strike), units: w.spend / best.ask };
}

export async function price(w: Wish) {
  const { state, market, expiry, option, strikes, units } = await look(w);
  return {
    market: market.symbol, direction: w.direction, priceNow: priced(market.spot), strike: option.strike, ends: date(expiry), spend: w.spend,
    breakEven: priced(option.breakEven), topPayoutAt: priced(option.capPrice), mostYouCanLose: w.spend, mostYouCanGetBack: w.spend * PAYOUT_MULTIPLE,
    worthIfClosedNow: round(units * option.bid), otherStrikes: strikes.filter((k) => k !== option.strike), sales: closedNow(state) ?? "Open",
    meaning: `It makes money only if ${market.symbol} ends ${w.direction === "up" ? "above" : "below"} ${priced(option.breakEven)}. If it ends ${w.direction === "up" ? "at or below" : "at or above"} ${option.strike}, the whole $${w.spend} is lost.`,
  };
}

const worse = (breakEven: number, limit: number, up: boolean) => (up ? breakEven > limit : breakEven < limit);

export interface SignedQuote { quote: Record<string, any>; signature: Hex | null; closed: string | null }
/** Checks that what the site signed is what was asked for, and returns it ready for the contract. */
export function checkQuote(q: SignedQuote, want: { buyer: Address; marketId: number; up: boolean; strike: number; spend: number; expiry: number; worst: number; now: number }) {
  if (!q.signature) throw new Plain(q.closed ?? "Nothing is being sold right now.");
  const n = (k: string) => BigInt(q.quote[k]);
  const terms = {
    buyer: q.quote.buyer as Address, marketId: n("marketId"), isCall: q.quote.isCall as boolean, strike: n("strike"), size: n("size"), expiry: n("expiry"),
    premium: n("premium"), maxPayout: n("maxPayout"), deadline: n("deadline"), nonce: n("nonce"), forOrder: n("forOrder"),
  };
  const cost = BigInt(Math.round(want.spend * 1e6));
  const strike = Number(terms.strike) / 1e8;
  const good = isAddress(terms.buyer) && terms.buyer.toLowerCase() === want.buyer.toLowerCase() && terms.marketId === BigInt(want.marketId) && terms.isCall === want.up
    && terms.premium === cost && terms.maxPayout === cost * BigInt(PAYOUT_MULTIPLE) && Math.abs(strike / want.strike - 1) < 0.001 && terms.size > 0n && terms.forOrder === 0n
    && Number(terms.deadline) < want.now + 600;
  if (!good) throw new Plain("The offer is not what was asked for, so nothing was bought.");
  if (Number(terms.expiry) !== want.expiry) throw new Plain("The end time has just changed. Ask for a price again.");
  const breakEven = strike + ((want.up ? 1 : -1) * want.spend) / (Number(terms.size) / 1e18);
  if (worse(breakEven, want.worst, want.up)) throw new Plain(`The price moved: you would now need ${priced(breakEven)}. Ask for a price again.`);
  return { terms, breakEven };
}

const errorName = (e: any): string | undefined => e?.data?.errorName ?? (e?.cause ? errorName(e.cause) : undefined);
export function explain(e: any): string {
  if (e instanceof Plain) return e.message;
  const name = errorName(e);
  if (name === "QuoteExpired") return "That price ran out before it was confirmed. Try again.";
  if (name === "OverLimit" || name === "ReserveTooLow") return "This market is sold out for now. Try a smaller amount.";
  if (name === "AlreadyClosed" || name === "AlreadyExpired") return "This one has already ended.";
  if (name === "BuyingPaused") return "Sales are paused right now.";
  if (/insufficient funds|exceeds the balance/i.test(e?.message ?? "")) return "The wallet needs a little ETH on Ink for network fees.";
  return `Something went wrong: ${e?.shortMessage ?? e?.message ?? e}. Look at my_bets before trying again.`;
}

/** Checks a transaction, sends it and waits until it is done. `sending` runs just before money can move. */
async function send(request: any, sending = () => {}) {
  const me = home.account();
  const { request: checked } = await settled(() => pub.simulateContract({ ...request, account: me }), 4);
  sending();
  const hash = await createWalletClient({ chain, account: me, transport: http() }).writeContract(checked as any);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
  return { ok: receipt.status === "success", logs: receipt.logs, hash };
}

const held = (who: Address) => pub.readContract({ address: net.usd, abi: usdAbi, functionName: "balanceOf", args: [who] });

/** `agreed` is the breakeven of an earlier price. The bet is refused if it has become clearly worse. */
export const buy = (w: Wish & { agreedBreakEven?: number }) => home.alone(async () => {
  const { mode } = home.settings();
  home.checkLimits(w.spend);
  const { state, market, expiry, option, units } = await look(w);
  const up = w.direction === "up";
  const worst = (w.agreedBreakEven ?? option.breakEven) * (1 + (up ? SLIP : -SLIP));
  if (worse(option.breakEven, worst, up)) throw new Plain(`The price moved: you would now need ${priced(option.breakEven)}. Ask for a price again.`);
  if (!market.open || market.stale) throw new Plain(`${market.symbol} is not being sold right now.`);

  if (mode === "practice") {
    const bets = home.practiceBets();
    const bet: PracticeBet = {
      id: `p${bets.length + 1}`, market: market.symbol, up, strike: option.strike, units, cost: w.spend, max: w.spend * PAYOUT_MULTIPLE, expiry, openedAt: state.now,
      payout: null, closedEarly: false,
    };
    home.count(w.spend, mode);
    home.savePractice([...bets, bet]);
    return { practice: true, id: bet.id, market: bet.market, direction: w.direction, strike: bet.strike, spent: bet.cost, breakEven: priced(option.breakEven), ends: date(expiry), note: "Practice only. No money was used." };
  }

  const closed = closedNow(state);
  if (closed) throw new Plain(closed);
  if (state.desk.toLowerCase() !== net.desk.toLowerCase()) throw new Plain(`Duets has a new contract, which this tool does not know. Download the newest tool from ${net.site}/duets-agent.mjs.`);
  const me = home.account().address;
  const cost = BigInt(Math.round(w.spend * 1e6));
  const [dollars, allowed] = await Promise.all([held(me), pub.readContract({ address: net.usd, abi: usdAbi, functionName: "allowance", args: [me, net.desk] })]);
  if (dollars < cost) throw new Plain(`The wallet ${me} holds $${round(Number(dollars) / 1e6)}, which is not enough. It needs USDT0 on Ink.`);
  // Exactly what this bet costs, so that nothing is ever left for the contract to take.
  if (allowed < cost && !(await send({ address: net.usd, abi: usdAbi, functionName: "approve", args: [net.desk, cost] })).ok) throw new Plain("The network refused the payment permission. Nothing was bought.");
  const signed = await api<SignedQuote>(`quote?market=${market.symbol}&side=${w.direction}&days=${w.days}&budget=${w.spend}&strike=${option.strike}&buyer=${me}`);
  const { terms, breakEven } = checkQuote(signed, { buyer: me, marketId: market.id, up, strike: option.strike, spend: w.spend, expiry, worst, now: state.now });
  let undo = () => {};
  const { ok, logs, hash } = await send({ address: net.desk, abi: deskAbi, functionName: "buy", args: [terms, signed.signature] }, () => { undo = home.count(w.spend, mode); });
  if (!ok) {
    undo();
    throw new Plain("The network refused the purchase. Nothing was bought.");
  }
  const id = String(parseEventLogs({ abi: deskAbi, logs, eventName: "Bought" })[0].args.id);
  return { practice: false, id, market: market.symbol, direction: w.direction, strike: Number(terms.strike) / 1e8, spent: w.spend, breakEven: priced(breakEven), ends: date(expiry), transaction: hash, link: `${net.site}/#/bet/${id}` };
});

/** What a practice bet is worth at a price. */
export function worth(b: PracticeBet, spot: number, vol: number, now: number): number {
  const gain = (b.up ? 1 : -1) * (spot - b.strike) * b.units;
  if (now >= b.expiry) return Math.min(b.max, Math.max(0, gain));
  return Math.max(0, b.units * cappedPrice(b.up ? "call" : "put", spot, b.strike, b.max / b.units, (b.expiry - now) / YEAR_SECONDS, vol));
}

/** The last price at or before a moment. Each candle is [start, open, high, low, close]. */
export function priceAt(candles: number[][], seconds: number, length: number): number | null {
  const last = candles.findLast((c) => c[0] + length <= seconds);
  return last && seconds - last[0] <= 3 * length ? last[4] : null;
}

async function finalPrice(b: PracticeBet, now: number) {
  const age = now - b.expiry;
  const [interval, length] = age < 6 * 3600 ? ["1m", 60] as const : age < 3 * 86400 ? ["15m", 900] as const : ["1h", 3600] as const;
  return priceAt(await api<number[][]>(`candles?market=${b.market}&interval=${interval}`), b.expiry, length);
}

/** Works out the practice bets that have ended. */
async function finishPractice(s: State) {
  const bets = home.practiceBets();
  let changed = false;
  for (const b of bets) {
    if (b.payout !== null || s.now < b.expiry + 60) continue;
    const end = await finalPrice(b, s.now).catch(() => null);
    if (end === null) continue;
    b.payout = round(worth(b, end, 0, b.expiry));
    changed = true;
  }
  if (changed) home.savePractice(bets);
  return bets;
}

async function practiceList(s: State) {
  return (await finishPractice(s)).map((b) => {
    const m = s.markets.find((m) => m.symbol === b.market);
    const over = b.payout !== null;
    return {
      id: b.id, market: b.market, direction: b.up ? "up" : "down", strike: b.strike, spent: b.cost, ends: date(b.expiry),
      status: over ? (b.closedEarly ? "closed early" : "ended") : s.now >= b.expiry ? "waiting for the final price" : "open",
      worthNow: over || !m || s.now >= b.expiry ? null : round(worth(b, m.spot, m.vol, s.now)), paidOut: b.payout,
    };
  });
}

export async function myBets() {
  const s = await api<State>("state");
  const real = home.hasKey() ? await api<Option[]>(`options?buyer=${home.account().address}`) : [];
  return {
    mode: home.settings().mode,
    bets: real.map((o) => ({
      id: o.id, market: o.market, direction: o.up ? "up" : "down", strike: o.strike, spent: o.cost, breakEven: priced(o.breakEven), ends: date(o.expiry),
      status: o.closed ? (o.cashedOut ? "closed early" : "ended") : o.expiry <= s.now ? "waiting for the final price" : "open",
      worthNow: o.value === null ? null : round(o.value), closePaysNow: o.cashOut, finalPrice: o.settlementPrice, paidOut: o.payout,
    })),
    practiceBets: await practiceList(s),
  };
}

export const closeBet = ({ id, atLeast = 0 }: { id: string; atLeast?: number }) => home.alone(async () => {
  const s = await api<State>("state");
  const tooLow = (now: number) => { if (now < atLeast) throw new Plain(`It would pay $${now} now, which is less than $${atLeast}. Nothing was closed.`); };
  if (id.startsWith("p")) {
    const bets = await finishPractice(s);
    const b = bets.find((b) => b.id === id);
    const m = b && s.markets.find((m) => m.symbol === b.market);
    if (!b || !m) throw new Plain(`There is no practice bet ${id}.`);
    if (b.payout !== null || s.now > b.expiry - s.cashOutStop) throw new Plain("This one can no longer be closed early.");
    const pays = Math.floor(worth(b, m.spot, m.vol, s.now) * (1 - CLOSING_FEE) * 100) / 100;
    tooLow(pays);
    Object.assign(b, { payout: pays, closedEarly: true });
    home.savePractice(bets);
    return { practice: true, id, paidOut: pays, spent: b.cost };
  }
  if (!/^\d+$/.test(id)) throw new Plain("That is not the number of a bet. Look at my_bets.");
  if (home.settings().mode !== "real") throw new Plain("The tool is in practice mode, so it leaves real bets alone. The person you work for can close this one on the site, or turn real money on.");
  const { option } = await api<{ option: Option | null }>(`option?id=${id}`);
  if (option?.buyer.toLowerCase() !== home.account().address.toLowerCase()) throw new Plain(`Bet ${id} does not belong to this wallet.`);
  const { offer, signature } = await api<{ offer: { id: string; amount: string; deadline: string; forExit: boolean }; signature: Hex }>(`cashout?id=${id}`);
  const pays = Number(offer.amount) / 1e6;
  if (offer.id !== id) throw new Plain("The offer is for another bet, so nothing was closed.");
  tooLow(pays);
  const { ok, hash } = await send({ address: net.desk, abi: deskAbi, functionName: "cashOut", args: [{ id: BigInt(offer.id), amount: BigInt(offer.amount), deadline: BigInt(offer.deadline), forExit: offer.forExit }, signature] });
  if (!ok) throw new Plain("The network refused it. The bet is still open.");
  return { practice: false, id, paidOut: pays, spent: option.cost, transaction: hash };
});

export async function wallet() {
  const s = home.settings();
  const limits = { mode: s.mode, limitPerBet: s.perBet, limitPer24Hours: s.perDay, spentInLast24Hours: home.spentToday(s.mode) };
  if (!home.hasKey()) return { ...limits, address: null, note: "There is no wallet yet, so only practice works. The person you work for can make one with the `setup` command." };
  const { address } = home.account();
  const [dollars, eth] = await Promise.all([held(address), pub.getBalance({ address })]);
  return { ...limits, address, network: "Ink", usdt0: round(Number(dollars) / 1e6), ethForFees: formatEther(eth) };
}

/** Sends everything the wallet holds to its owner. Only from the command line, never offered to an agent. */
export async function withdraw(to: string, say: (text: string) => void) {
  if (!isAddress(to)) throw new Plain("That is not a wallet address.");
  const me = home.account();
  if ([net.usd, net.desk, me.address].some((a) => a.toLowerCase() === to.toLowerCase())) throw new Plain("Money sent to that address would be lost or come straight back.");
  await home.alone(async () => {
    const dollars = await held(me.address);
    if (dollars > 0n) {
      if (!(await send({ address: net.usd, abi: usdAbi, functionName: "transfer", args: [to, dollars] })).ok) throw new Plain("The network refused it. Nothing was sent.");
      say(`Sent $${round(Number(dollars) / 1e6)} to ${to}`);
    } else say("There are no dollars in the wallet.");
  });
}
