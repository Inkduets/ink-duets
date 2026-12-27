import { useEffect, useState } from "preact/hooks";
import { usePoll, type Market, type Quote, type State } from "./api.ts";
import type { Payoff } from "./charts.tsx";
import { usd } from "./format.ts";
import { network } from "./network.ts";
import { explain, type Account } from "./wallet.ts";

const NOBODY = "0x0000000000000000000000000000000000000001";

interface Wish { state: State; market: Market; account: Account; up: boolean; days: number | undefined; budget: string; strike?: number | null }

/** A live price for what is being chosen. Without a `strike` the server takes the one at the market. Null means there is none to ask for. */
export function useQuote({ state, market, account, up, days, budget, strike }: Wish) {
  const spend = Number(budget);
  const valid = spend >= state.minBudget && spend <= state.maxBudget;
  const query = `market=${market.symbol}&side=${up ? "up" : "down"}&days=${days}&budget=${spend}${strike === undefined ? "" : `&strike=${strike}`}`;
  const quote = usePoll<Quote>(valid && days !== undefined && strike !== null ? `quote?${query}&buyer=${account.address ?? NOBODY}` : null, 6);
  // Never show the terms of one option next to the choices of another.
  const q = valid && !quote.stale && !quote.error ? quote.data : null;
  const option: Payoff | null = q && {
    up, strike: Number(q.quote.strike) / 1e8, size: Number(q.quote.size) / 1e18, cost: Number(q.quote.premium) / 1e6,
    max: Number(q.quote.maxPayout) / 1e6, breakEven: q.breakEven, capPrice: q.capPrice,
    // All but crypto can run up to three days longer, over a weekend with a holiday.
    stretch: Math.sqrt(Math.max(1, ((days! + (market.group === "Crypto" ? 0 : 3)) * 86400) / (Number(q.quote.expiry) - state.now))),
  };
  return { spend, valid, query, q, option, error: quote.error ?? q?.closed ?? null };
}

interface Order { state: State; market: Market; account: Account; connect: () => void; bought: () => void; up: boolean; spend: number; valid: boolean; query: string; option: Payoff | null; refused: string | null }

/** The one button of a ticket: connect, get money, or buy. */
export function useBuy({ state, market, account, connect, bought, up, spend, valid, query, option, refused }: Order) {
  const net = network(state);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  useEffect(() => setNote(null), [market.symbol]);
  const needsMoney = account.balance !== null && account.balance < spend;

  const act = async (fn: () => Promise<void>, done: string) => {
    setBusy(true);
    setNote({ text: "Confirm in your wallet" });
    try {
      await fn();
      setNote({ text: done });
    } catch (e) {
      setNote({ text: explain(e), bad: true });
    }
    setBusy(false);
  };
  const submit = (e: Event) => {
    e.preventDefault();
    if (!state.funded) return;
    if (!account.address) return connect();
    if (needsMoney) return net.getMoney ? void window.open(net.getMoney, "_blank", "noopener") : void act(account.mint, "You now have $1,000 more of test money.");
    void act(async () => {
      const id = await account.buy(query, spend, { up, breakEven: option!.breakEven }, (text) => setNote({ text }));
      bought();
      location.hash = `#/bet/${id}`;
    }, "Bought. It pays out by itself when it ends.");
  };
  const label = !state.funded ? "Buying opens soon" : !account.address ? "Connect wallet" : needsMoney ? (net.getMoney ? `Get ${net.dollars}` : "Get $1,000 of test money") : `Buy ${up ? "call" : "put"} for ${usd(valid ? spend : 0, spend % 1 ? 2 : 0)}`;
  // Said under the button, because the price above it is a real one.
  const closed = state.funded ? null : { text: refused ?? "Buying opens once the reserve is funded.", bad: false };
  return { submit, label, note: note ?? closed, disabled: busy || state.paused || !state.funded || (!!account.address && !needsMoney && (!option || !!refused)) };
}

/** The size of a usual move until an option ends, as a fraction. */
export const usualMove = (market: Market, q: Quote | null, now: number) =>
  q ? market.vol * Math.sqrt(Math.max(0, Number(q.quote.expiry) - now) / 31_536_000) : 0;
