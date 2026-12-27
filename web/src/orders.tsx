import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { usePoll, type Market, type Option, type Order, type State } from "./api.ts";
import type { Payoff } from "./charts.tsx";
import { price, priceDigits, span, usd } from "./format.ts";
import { useLook } from "./look.ts";
import { network } from "./network.ts";
import { Tabs } from "./ui.tsx";
import { explain, type Account } from "./wallet.ts";

/** How much further away the breakeven may end up than it would be today. Prices rise a little when a market moves fast. */
const SLACK = 1.6;
const WAITS = [[1, "1 day"], [7, "7 days"], [30, "30 days"]] as const;
/** Better by this much, as quick choices. */
const STEPS = [0.01, 0.02, 0.05];

export interface Limit { on: boolean; at: string; wait: number }
export const NO_LIMIT: Limit = { on: false, at: "", wait: 7 };

interface Wish { market: Market; up: boolean; option: Payoff | null; limit: Limit }

/** What an order would ask for, or why it cannot be made yet. */
export function orderTerms({ market, up, option, limit }: Wish) {
  const at = Number(limit.at);
  if (!(at > 0)) return { terms: null, why: null };
  if (up ? at >= market.spot : at <= market.spot) return { terms: null, why: `Pick a price ${up ? "below" : "above"} ${price(market.spot)}. To buy at today's price, choose "Buy now".` };
  if (Math.abs(at / market.spot - 1) > 0.5) return { terms: null, why: "That is too far from today's price." };
  if (!option) return { terms: null, why: null };
  // It buys at the market, whatever strike is looked at now. The larger of the two is never less than what that needs.
  const now = Math.max(Math.abs(option.breakEven - option.strike), Math.abs(option.breakEven - market.spot));
  const distance = now * (at / market.spot) * SLACK * (option.stretch ?? 1);
  return { terms: { trigger: at, worstBreakEven: at + (up ? distance : -distance) }, why: null };
}

/** Buy now, or wait for a better price. */
export const WhenTabs = ({ limit, set }: { limit: Limit; set: (l: Limit) => void }) => (
  <Tabs label="When to buy" class="tabs when" value={limit.on ? "later" : "now"} set={(v) => set({ ...limit, on: v === "later" })} items={[["now", "Buy now"], ["later", "At my price"]]} />
);

export function LimitFields({ market, up, option, limit, set }: Wish & { set: (l: Limit) => void }) {
  const { terms, why } = orderTerms({ market, up, option, limit });
  const digits = priceDigits(market.spot);
  const better = (by: number) => (market.spot * (1 + (up ? -by : by))).toFixed(digits);
  return (
    <div class="limit">
      <fieldset class="spend">
        <legend><label for="limit">Buy when {market.symbol} {up ? "drops to" : "rises to"}</label></legend>
        <div class="money"><span>$</span><input id="limit" type="number" inputMode="decimal" min="0" step="any" required value={limit.at} onInput={(e) => set({ ...limit, at: e.currentTarget.value })} /></div>
        <div class="choices small">{STEPS.map((s) => <button key={s} type="button" aria-pressed={limit.at === better(s)} onClick={() => set({ ...limit, at: better(s) })}>{up ? "−" : "+"}{s * 100}%</button>)}</div>
      </fieldset>
      <fieldset>
        <legend>Keep waiting for</legend>
        <div class="choices small">{WAITS.map(([d, text]) => <button key={d} type="button" aria-pressed={limit.wait === d} onClick={() => set({ ...limit, wait: d })}>{text}</button>)}</div>
      </fieldset>
      {why ? <p class="hint" role="status">{why}</p> : terms && (
        <dl class="summary">
          <div><dt>{market.symbol} now</dt><dd>{price(market.spot)}</dd></div>
          <div><dt>{up ? "Breakeven at most" : "Breakeven at least"}</dt><dd>{price(terms.worstBreakEven, market.spot)}</dd></div>
        </dl>
      )}
      <p class="hint">Your money waits in the contract, and the option starts when it is bought. Cancel whenever you like and it comes straight back.</p>
    </div>
  );
}

interface Placing extends Wish { state: State; account: Account; connect: () => void; days: number | undefined; spend: number; valid: boolean; placed: () => void }

/** The one button of a ticket while it is set to wait. */
export function useOrder({ state, market, account, connect, up, days, spend, valid, option, limit, placed }: Placing) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  useEffect(() => setNote(null), [market.symbol, limit.on]);
  const net = network(state);
  const { terms } = orderTerms({ market, up, option, limit });
  const needsMoney = account.balance !== null && account.balance < spend;
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!account.address) return connect();
    if (!terms || !days) return;
    setBusy(true);
    try {
      await account.placeOrder({ marketId: market.id, up, days, spend, wait: limit.wait, ...terms }, (text) => setNote({ text }));
      setNote({ text: `Done. It buys by itself when ${market.symbol} gets to ${price(terms.trigger, market.spot)}.` });
      placed();
    } catch (e) {
      setNote({ text: explain(e), bad: true });
    }
    setBusy(false);
  };
  const label = !state.funded ? "Buying opens soon" : !account.address ? "Connect wallet" : needsMoney ? `You need ${usd(spend)} in ${net.dollars}` : `Set order for ${usd(valid ? spend : 0, spend % 1 ? 2 : 0)}`;
  return { submit, label, note, disabled: busy || state.paused || !state.funded || (!!account.address && (needsMoney || !valid || !terms || !market.open)) };
}

/** Orders that still wait for their price. */
export function Orders({ account, state, round, empty }: { account: Account; state: State; round?: number; empty?: ComponentChildren }) {
  const simple = useLook().look === "simple";
  const { data, refresh } = usePoll<Order[]>(account.address ? `orders?buyer=${account.address}` : null, 4);
  const [busy, setBusy] = useState<number | null>(null);
  const [note, setNote] = useState("");
  // The server takes a few seconds to notice.
  const [cancelled, setCancelled] = useState<number[]>([]);
  useEffect(() => { if (round) void refresh(); }, [round]);
  const waiting = data?.filter((o) => o.status === "waiting" && !cancelled.includes(o.id)) ?? [];
  const said = note && <p class="note" role="status">{note}</p>;
  if (!waiting.length) return <>{empty && <p class="empty">{data || !account.address ? empty : "Loading."}</p>}{said}</>;
  const cancel = async (id: number) => {
    setBusy(id);
    setNote("Confirm in your wallet");
    try {
      await account.cancelOrder(id);
      setCancelled((ids) => [...ids, id]);
      setNote("Cancelled. Your money is back in your wallet.");
      await refresh();
    } catch (e) {
      setNote(explain(e));
    }
    setBusy(null);
  };
  const heads = ["Market", "Direction", "Buys at", "Now", "Spend", "Runs for", "Waits for", ""];
  const cells = (o: Order): ComponentChildren[] => {
    const spot = state.markets.find((m) => m.symbol === o.market)?.spot;
    return [<b>{o.market}</b>, <span class={`side ${o.up ? "up" : "down"}`}>{simple ? (o.up ? "Up" : "Down") : o.up ? "Call" : "Put"}</span>, price(o.trigger, spot), spot ? price(spot) : "–", usd(o.spend), o.days ? `${o.days} day${o.days > 1 ? "s" : ""}` : "–",
      o.goodUntil > state.now ? span(o.goodUntil - state.now) : "Returning money", <button class={simple ? "quiet watch" : "quiet tiny"} type="button" disabled={busy !== null} onClick={() => void cancel(o.id)}>Cancel</button>];
  };
  return (
    <>
      <div class="table orders"><table>
        <thead><tr>{heads.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{waiting.map((o) => <tr key={o.id}>{cells(o).map((c, i) => <td key={i} data-label={heads[i]}>{c}</td>)}</tr>)}</tbody>
      </table></div>
      {said}
    </>
  );
}

/** Lets an option close by itself once it pays enough, or too little. */
export function ExitForm({ option: o, state, account, done }: { option: Option; state: State; account: Account; done: () => void }) {
  const simple = useLook().look === "simple";
  const [open, setOpen] = useState(false);
  const [take, setTake] = useState("");
  const [stop, setStop] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  // What was just saved, until the server has seen it too.
  const [saved, setSaved] = useState<Option["exit"] | undefined>(undefined);
  useEffect(() => setSaved(undefined), [o.id, o.exit?.takeAt, o.exit?.stopAt]);
  const exit = saved === undefined ? o.exit : saved;
  if (account.address?.toLowerCase() !== o.buyer.toLowerCase() || o.cashOut === null) return null;
  // Closing early costs 3%, so it never pays all of the most an option can pay.
  const most = Math.floor(o.max * 95) / 100;
  const [t, s] = [Number(take || 0), Number(stop || 0)];
  const wrong = t && (t <= o.cashOut! || t > most) ? `Take profit has to be between ${usd(o.cashOut!)} and ${usd(most)}.`
    : s && s >= o.cashOut! ? `Stop loss has to be below ${usd(o.cashOut!)}, what it pays now.` : t < 0 || s < 0 ? "Pick an amount above zero." : null;
  const save = async (takeAt: number, stopAt: number) => {
    setBusy(true);
    setNote({ text: "Confirm in your wallet" });
    try {
      await account.setExit(o.id, takeAt, stopAt);
      setSaved(takeAt || stopAt ? { takeAt, stopAt, stopFloor: stopAt / 2 } : null);
      setNote({ text: takeAt || stopAt ? "Saved. You can close this page." : "Turned off." });
      setOpen(false);
      done();
    } catch (e) {
      setNote({ text: explain(e), bad: true });
    }
    setBusy(false);
  };
  const edit = () => {
    setTake(exit?.takeAt ? String(exit.takeAt) : "");
    setStop(exit?.stopAt ? String(exit.stopAt) : "");
    setNote(null);
    setOpen(true);
  };
  const field = (id: string, label: string, value: string, set: (v: string) => void, about: string) => (
    <label class="exit-field" for={id}><span>{label}</span><span class="money"><span>$</span><input id={id} type="number" inputMode="decimal" min="0" step="0.01" placeholder="Off" value={value} onInput={(e) => set(e.currentTarget.value)} /></span><small>{about}</small></label>
  );
  return (
    <section class={`exit ${simple ? "paper" : "panel"}`} aria-label="Close it by itself">
      <div class="exit-head">
        <div>
          <h2>Close it by itself</h2>
          <p>{!exit ? "Take profit or stop a loss, even while you are away."
            : [exit.takeAt ? `Takes profit at ${usd(exit.takeAt)}` : "", exit.stopAt ? `stops the loss at ${usd(exit.stopAt)}` : ""].filter(Boolean).join(", ").replace(/^s/, "S")}{exit && "."}</p>
        </div>
        {!open && <button class="quiet" type="button" onClick={edit}>{exit ? "Change" : "Set it"}</button>}
        {!open && exit && <button class="text" type="button" disabled={busy} onClick={() => void save(0, 0)}>Turn off</button>}
      </div>
      {open && (
        <form onSubmit={(e) => { e.preventDefault(); void save(t, s); }}>
          {field("take", "Take profit at", take, setTake, "Closes when you would get this or more")}
          {field("stop", "Stop loss at", stop, setStop, "Closes when you would get this or less")}
          <div class="exit-end">
            <button class="solid" type="submit" disabled={busy || !!wrong || (!t && !s)}>Save</button>
            <button class="text" type="button" onClick={() => setOpen(false)}>Cancel</button>
          </div>
          <p class="hint">{wrong ?? `It pays ${usd(o.cashOut!)} now. In a fast market a stop loss can pay less than you set, but never less than half of it: then it stays open. Nothing closes in the last ${state.cashOutStop / 60} minutes.`}</p>
        </form>
      )}
      {note && <p class={`note${note.bad ? " bad" : ""}`} role="status">{note.text}</p>}
    </section>
  );
}
