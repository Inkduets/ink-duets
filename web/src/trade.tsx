import { useEffect, useMemo, useState } from "preact/hooks";
import { usePoll, type Expiry, type Market, type Option, type Quote, type State } from "./api.ts";
import { usualMove, useBuy, useQuote } from "./buy.ts";
import { Book, Chain, strikeFor } from "./chain.tsx";
import { PayoffChart, PriceChart, type Payoff } from "./charts.tsx";
import { date, percent, price, span, strikePrice, unitPrice, usd } from "./format.ts";
import { Icon } from "./icons.tsx";
import { network } from "./network.ts";
import { LimitFields, NO_LIMIT, Orders, useOrder, WhenTabs } from "./orders.tsx";
import { contractName, day, dollars, Everyone, Finished, GreekTable, Hedges, Positions, small } from "./tables.tsx";
import { Move, Nado, Panel, Protection, Tabs } from "./ui.tsx";
import type { Account } from "./wallet.ts";

interface TradeProps { state: State; market: Market; account: Account; mine: Option[] | null; bought: () => void; connect: () => void }

export function Trade({ state, market, account, mine, bought, connect }: TradeProps) {
  const [view, setView] = useState<"chain" | "chart">("chain");
  const [up, setUp] = useState(true);
  const [days, setDays] = useState(3);
  const [aim, setAim] = useState<number | null>(null);
  const [budget, setBudget] = useState("25");
  const [placed, setPlaced] = useState(0);
  useEffect(() => setAim(null), [market.symbol]);

  const chain = usePoll<Expiry[]>(`chain?market=${market.symbol}`, 4);
  // Around holidays two lengths can end on the same day, which is then listed once.
  const expiries = (chain.stale ? [] : chain.data ?? []).filter((e, i, all) => e.expiry && all.findIndex((x) => x.expiry === e.expiry) === i);
  const wanted = chain.stale ? undefined : chain.data?.find((e) => e.days === days);
  const shown = expiries.find((e) => e.expiry === wanted?.expiry) ?? expiries[0];
  const strike = strikeFor(shown, up, aim, market.spot);

  const quote = useQuote({ state, market, account, up, days: shown?.days, budget, strike });
  const { option } = quote;
  const levels = useMemo(
    () => (option ? [{ price: option.breakEven, label: "Breakeven" }, { price: option.strike, label: "Strike" }, { price: option.capPrice, label: "Top payout" }] : []),
    [option?.breakEven, option?.capPrice, option?.strike],
  );
  const choose = (isCall: boolean, k: number) => { setUp(isCall); setAim(k); };

  return (
    <main class="trade">
      <Panel class="market-bar">
        <h1>{market.symbol}<small>{market.name}</small></h1>
        <p class="spot-price">{price(market.spot)}</p>
        <dl>
          <div><dt>24 hours</dt><dd><Move value={market.change} /></dd></div>
          <div><dt>High</dt><dd>{price(market.high, market.spot)}</dd></div>
          <div><dt>Low</dt><dd>{price(market.low, market.spot)}</dd></div>
          <div><dt>Volatility</dt><dd>{(market.vol * 100).toFixed(1)}%</dd></div>
          <div><dt>Nado funding, a day</dt><dd>{market.funding === null ? "–" : percent(market.funding, 3)}</dd></div>
          <div><dt>Nado hedge</dt><dd><Protection market={market} brief /></dd></div>
        </dl>
      </Panel>
      <Panel class="desk">
        <div class="bar">
          <Tabs label="Expiry" class="tabs line" value={shown?.days ?? 0} set={setDays} items={expiries.map((e) => [e.days, day(e.expiry!)] as const)} />
          <Tabs label="Show" class="switch" value={view} set={setView} items={[["chain", "Chain"], ["chart", "Chart"]]} />
        </div>
        {view === "chain" ? (
          <>
            <p class="sides-head"><b>Calls</b><span>{shown && <><b>{date(shown.expiry!)}</b> {span(shown.expiry! - state.now)}</>}</span><b>Puts</b></p>
            <Chain {...{ market, shown, up, strike }} error={chain.error} pick={choose} />
          </>
        ) : <PriceChart market={market} levels={levels} first="candles" />}
      </Panel>
      <Activity {...{ state, account, mine, connect, placed }} />
      <Ticket {...{ state, market, account, connect, bought, up, setUp, setAim, shown, strike, budget, setBudget }} placed={() => setPlaced(placed + 1)} {...quote} error={quote.error ?? shown?.closed ?? chain.error} />
    </main>
  );
}

function Activity({ state, account, mine, connect, placed }: { state: State; account: Account; mine: Option[] | null; connect: () => void; placed: number }) {
  const [tab, setTab] = useState<"positions" | "orders" | "greeks" | "history" | "all" | "hedge">("positions");
  useEffect(() => { if (placed) setTab("orders"); }, [placed]);
  const trades = usePoll<Option[]>(tab === "all" ? "trades" : null, 5);
  const open = mine?.filter((o) => !o.closed) ?? null;
  const personal = tab === "positions" || tab === "orders" || tab === "greeks" || tab === "history";
  return (
    <Panel class="activity">
      <div class="bar">
        <Tabs label="Show" class="tabs line" value={tab} set={setTab} items={[
          ["positions", `Positions${open?.length ? ` (${open.length})` : ""}`], ["orders", "Orders"], ["greeks", "Greeks"], ["history", "History"], ["all", "All trades"], ["hedge", "Nado hedge"],
        ]} />
      </div>
      <div class="scroll">
        {personal && !account.address ? (
          <div class="blank"><Icon name="wallet" size={26} /><p>Wallet not connected</p><button class="quiet" type="button" onClick={connect}>Connect wallet</button></div>
        ) : tab === "positions" ? <Positions options={open} now={state.now} />
          : tab === "orders" ? <Orders account={account} state={state} round={placed} empty="No waiting orders. Choose At my price in the ticket to set one." />
          : tab === "greeks" ? <GreekTable options={open} />
          : tab === "history" ? <Finished options={mine?.filter((o) => o.closed) ?? null} />
          : tab === "all" ? <Everyone options={trades.data} now={state.now} />
          : <Hedges markets={state.markets} />}
      </div>
    </Panel>
  );
}

interface TicketProps {
  state: State; market: Market; account: Account; connect: () => void; bought: () => void;
  up: boolean; setUp: (v: boolean) => void; setAim: (strike: number | null) => void; shown: Expiry | undefined; strike: number | null; budget: string; setBudget: (v: string) => void; placed: () => void;
  spend: number; valid: boolean; query: string; q: Quote | null; option: Payoff | null; error: string | null;
}

function Ticket(t: TicketProps) {
  const { state, market, account, option, q, spend } = t;
  const net = network(state);
  const [tab, setTab] = useState<"payoff" | "book" | "terms">("payoff");
  const refused = t.valid ? t.error : null;
  const [limit, setLimit] = useState(NO_LIMIT);
  useEffect(() => setLimit((l) => ({ ...l, at: "" })), [market.symbol, t.up]);
  // An order buys at the market when it gets there, so the strike is not chosen now.
  const wait = (l: typeof limit) => { if (l.on && !limit.on) t.setAim(null); setLimit(l); };
  const now = useBuy({ ...t, refused });
  const order = useOrder({ ...t, days: t.shown?.days, limit });
  const buy = limit.on ? order : now;
  const strikes = (t.shown?.rows ?? []).filter((r) => (t.up ? r.call : r.put)?.ask).map((r) => r.strike);
  const greek = (name: string, value: string | undefined, about: string) => <div><dt title={about}>{name}</dt><dd>{value ?? "–"}</dd></div>;

  return (
    <form class="ticket panel" onSubmit={buy.submit}>
      <div class="bar">
        <h2 class="contract">{limit.on ? `${market.symbol} ${t.up ? "call" : "put"} at my price` : option && q ? contractName(market.symbol, Number(q.quote.expiry), option.strike, option.up) : market.name}</h2>
      </div>
      <WhenTabs limit={limit} set={wait} />
      <div class="ticket-body">
        <div class="sides" role="radiogroup" aria-label="Direction">
          {[true, false].map((v) => (
            <label key={String(v)} class={v ? "up" : "down"}>
              <input type="radio" name="side" checked={t.up === v} onChange={() => { t.setUp(v); t.setAim(null); }} />
              <span><Icon name={v ? "up" : "down"} size={16} />{v ? "Call" : "Put"}</span>
            </label>
          ))}
        </div>
        {!limit.on && <label class="pair">Strike
          <select value={String(t.strike)} onChange={(e) => t.setAim(Number(e.currentTarget.value))}>{strikes.map((k) => <option key={k} value={String(k)}>${strikePrice(k)}</option>)}</select>
        </label>}
        <fieldset class="spend">
          <legend><label for="budget">Premium to pay</label></legend>
          <div class="money"><span>$</span><input id="budget" type="number" inputMode="decimal" min={state.minBudget} max={state.maxBudget} step="any" required value={t.budget} onInput={(e) => t.setBudget(e.currentTarget.value)} /></div>
          <div class="choices small">
            {[5, 10, 25, 50, 100, 200].filter((v) => v >= state.minBudget && v <= state.maxBudget).map((v) => <button key={v} type="button" aria-pressed={spend === v} onClick={() => t.setBudget(String(v))}>${v}</button>)}
          </div>
        </fieldset>
        {limit.on ? <><LimitFields {...{ market, up: t.up, option, limit }} set={wait} />{refused && <p class="hint">{refused}</p>}</> : <><dl class="limits">
          <div><dt>Max loss</dt><dd class="down">{option ? usd(option.cost) : "–"}</dd></div>
          <div><dt>Breakeven</dt><dd>{option ? price(option.breakEven, option.strike) : "–"}</dd></div>
          <div><dt>Max profit</dt><dd class="up">{option ? usd(option.max - option.cost) : "–"}</dd></div>
        </dl>
        <div class="stage">
          {tab === "book" ? <Book market={market} /> : !option || !q ? (
            <p class="empty">{!t.valid ? `Enter an amount between $${state.minBudget} and $${state.maxBudget}.` : refused ?? "Getting a price."}</p>
          ) : tab === "payoff" ? <PayoffChart option={option} spot={q.spot} symbol={market.symbol} usual={usualMove(market, q, state.now)} /> : (
            <dl class="summary">
              <div><dt>Price for 1 {market.symbol}</dt><dd>{unitPrice(option.cost / option.size)}</dd></div>
              <div><dt>Size</dt><dd>{small(option.size)} {market.symbol}</dd></div>
              <div><dt>Payout stops growing at</dt><dd>{price(option.capPrice, option.strike)}</dd></div>
              <div><dt>Chance of a profit</dt><dd>about {Math.round(q.chance * 100)}%</dd></div>
              <div><dt>Volatility used</dt><dd>{(q.vol * 100).toFixed(1)}%</dd></div>
              <div><dt>Our fee, included</dt><dd>{usd(option.cost * (1 - 1 / (1 + q.markup)))}</dd></div>
              <div><dt>Expires</dt><dd>{date(Number(q.quote.expiry))}</dd></div>
              <div><dt>Settled by</dt><dd>{{ test: "Test price feed", chainlink: "Chainlink", nado: "Nado's price on Ink" }[market.settledBy]}, in dollars</dd></div>
            </dl>
          )}
        </div></>}
      </div>
      {!limit.on && <><dl class="greeks">
        {greek("Delta", option && q ? small(q.greeks.delta * option.size) : undefined, `Dollars gained when ${market.symbol} rises by $1`)}
        {greek("Gamma", option && q ? small(q.greeks.gamma * option.size) : undefined, `How fast delta changes when ${market.symbol} rises by $1`)}
        {greek("Vega", option && q ? dollars(q.greeks.vega * option.size) : undefined, "Dollars gained when volatility rises by one point")}
        {greek("Theta", option && q ? dollars(q.greeks.theta * option.size) : undefined, "What one day of waiting costs")}
      </dl>
      <Tabs label="Details" class="tabs foot" value={tab} set={setTab} items={[["payoff", "Payoff"], ["terms", "Terms"], ["book", "Nado book"]]} /></>}
      <div class="ticket-end">
        <button class="buy" type="submit" disabled={buy.disabled}>{buy.label}</button>
        {buy.note ? <p class={`note${buy.note.bad ? " bad" : ""}`} role="status">{buy.note.text}</p>
          : account.address && account.gas === 0n ? <p class="note">You need a little ETH on {net.name} for fees. <a href={net.getGas} target="_blank" rel="noopener">Get some</a>.</p>
          : <p class="note">Hedged on <Nado>Nado</Nado>. Your payout is held by the contract.</p>}
      </div>
    </form>
  );
}
