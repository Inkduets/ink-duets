import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { usePoll, type Market, type Option, type State } from "./api.ts";
import { usualMove, useBuy, useQuote } from "./buy.ts";
import { PayoffChart, PriceChart, Spark } from "./charts.tsx";
import { amount, date, percent, price, short, signed, span, usd } from "./format.ts";
import { checked, finalPrices, network } from "./network.ts";
import { LimitFields, NO_LIMIT, Orders, useOrder, WhenTabs } from "./orders.tsx";
import { LookSwitch, Move, Nado, Page, Protection, Seal, Tile } from "./ui.tsx";
import type { Account } from "./wallet.ts";

const PAGES = [["trade", "Trade"], ["challenges", "Challenges"], ["portfolio", "Portfolio"], ["agents", "Agents"], ["how", "How it works"]] as const;
/** Pages that belong to one in the menu, some of which only Pro has. */
const PARENT: Record<string, string> = { bet: "portfolio", history: "portfolio", challenge: "challenges", markets: "trade" };
/** The lengths offered here. Pro has more. */
const EASY = [1, 3, 7];

interface ShellProps { page: string; state: State | null; account: Account; connect: () => void; children: ComponentChildren }

export function SimpleShell({ page, state, account, connect, children }: ShellProps) {
  return (
    <>
      <header>
        <a class="brand" href="#/"><Seal size={34} class="filled" />Duets</a>
        <nav aria-label="Main">
          {PAGES.map(([id, label]) => <a key={id} href={`#/${id}`} aria-current={(PARENT[page] ?? page) === id ? "page" : undefined}>{label}</a>)}
        </nav>
        {state && <span class="network">{network(state).label}</span>}
        <LookSwitch class="views" />
        {account.address ? (
          <button class="quiet wallet" type="button" onClick={connect}>{account.balance !== null && <b>{usd(account.balance)}</b>}{short(account.address)}</button>
        ) : <button class="solid" type="button" onClick={connect}>Connect wallet</button>}
      </header>
      {children}
      {state && (
        <footer class="black">
          <p><b>Priced and hedged on <Nado>Nado</Nado>.</b> Settled and paid by a contract on Ink.</p>
          <p><a href={`${network(state).explorer}/address/${state.desk}`} target="_blank" rel="noopener">Contract {short(state.desk)}</a></p>
        </footer>
      )}
    </>
  );
}

function MarketList({ markets, current }: { markets: Market[]; current: string }) {
  const list = useRef<HTMLElement>(null);
  const groups = [...new Set(markets.map((m) => m.group))];
  useEffect(() => {
    // On small screens the list is a strip that scrolls sideways.
    const [box, chosen] = [list.current!, list.current!.querySelector<HTMLElement>("[aria-current]")];
    if (chosen) box.scrollLeft = chosen.offsetLeft - box.offsetLeft - (box.clientWidth - chosen.offsetWidth) / 2;
  }, [current]);
  return (
    <nav class="markets wash" aria-label="Markets" ref={list}>
      {groups.map((g) => (
        <section key={g}>
          <h2>{g}</h2>
          {markets.filter((m) => m.group === g).map((m) => (
            <a key={m.symbol} href={`#/trade/${m.symbol}`} aria-current={m.symbol === current ? "true" : undefined}>
              <span><b>{m.symbol}</b><small>{m.name}</small></span>
              <Spark points={m.spark} up={m.change >= 0} />
              <span class="right"><b>{price(m.spot)}</b><small><Move value={m.change} /></small></span>
            </a>
          ))}
        </section>
      ))}
    </nav>
  );
}

interface TradeProps { state: State; market: Market; account: Account; mine: Option[] | null; bought: () => void; connect: () => void }

export function SimpleTrade({ state, market, account, mine, bought, connect }: TradeProps) {
  const lengths = state.days.filter((d) => EASY.includes(d));
  const [up, setUp] = useState(true);
  const [days, setDays] = useState(3);
  const [budget, setBudget] = useState("25");
  const [tab, setTab] = useState<"mine" | "orders" | "all">("mine");
  const [limit, setLimit] = useState(NO_LIMIT);
  const [placed, setPlaced] = useState(0);
  useEffect(() => setLimit((l) => ({ ...l, at: "" })), [market.symbol, up]);
  const trades = usePoll<Option[]>("trades", 5);
  const { spend, valid, query, q, option, error } = useQuote({ state, market, account, up, days, budget });
  const refused = valid ? error : null;
  const now = useBuy({ state, market, account, connect, bought, up, spend, valid, query, option, refused });
  const order = useOrder({ state, market, account, connect, up, days, spend, valid, option, limit, placed: () => { setPlaced(placed + 1); setTab("orders"); } });
  const buy = limit.on ? order : now;
  const levels = useMemo(
    () => (option ? [{ price: option.breakEven, label: "Profit from" }, { price: option.capPrice, label: "Top payout" }] : []),
    [option?.breakEven, option?.capPrice],
  );
  const open = mine?.filter((o) => !o.closed) ?? null;
  const net = network(state);

  return (
    <main class="trade">
      <MarketList markets={state.markets} current={market.symbol} />
      <div class="centre">
        <section class="market-head">
          <h1>{market.name} <small>{market.symbol}</small></h1>
          <p class="big">{price(market.spot)}</p>
          <p class="source"><i />Live from <Nado>Nado</Nado></p>
          <dl>
            <div><dt>24 hours</dt><dd>{percent(market.change)}</dd></div>
            <div><dt>High</dt><dd>{price(market.high, market.spot)}</dd></div>
            <div><dt>Low</dt><dd>{price(market.low, market.spot)}</dd></div>
            <div><dt>Usual daily move</dt><dd>±{(market.vol / Math.sqrt(365) * 100).toFixed(1)}%</dd></div>
          </dl>
        </section>
        <PriceChart market={market} levels={levels} />
        <section class="activity paper">
          <div class="tabs" role="group" aria-label="Show">
            <button type="button" aria-pressed={tab === "mine"} onClick={() => setTab("mine")}>Your open options{open?.length ? ` (${open.length})` : ""}</button>
            <button type="button" aria-pressed={tab === "orders"} onClick={() => setTab("orders")}>Waiting orders</button>
            <button type="button" aria-pressed={tab === "all"} onClick={() => setTab("all")}>Everyone's options</button>
          </div>
          {tab === "all" ? <OptionTable options={trades.data} now={state.now} kind="everyone" empty="Nothing sold yet. Buy the first one." />
            : tab === "orders" ? <Orders account={account} state={state} round={placed} empty={account.address ? 'No orders. Choose "At my price" to buy when a market gets to a price you like.' : "Connect a wallet to see your orders."} />
            : account.address ? <OptionTable options={open} now={state.now} kind="open" empty="You have no open options. Buy one and it will show up here." />
            : <p class="empty">Connect a wallet to see your options.</p>}
        </section>
      </div>
      <form class="ticket black" onSubmit={buy.submit}>
        <WhenTabs limit={limit} set={setLimit} />
        <div class="sides" role="radiogroup" aria-label="Direction">
          {[true, false].map((v) => (
            <label key={String(v)} class={v ? "up" : "down"}>
              <input type="radio" name="side" value={v ? "up" : "down"} checked={up === v} onChange={() => setUp(v)} />
              <span>{v ? "Up" : "Down"}<small>{v ? "Call option" : "Put option"}</small></span>
            </label>
          ))}
        </div>
        <fieldset>
          <legend>Ends in</legend>
          <div class="choices">
            {lengths.map((d) => (
              <label key={d}><input type="radio" name="days" value={d} checked={days === d} onChange={() => setDays(d)} /><span>{d === 1 ? "1 day" : `${d} days`}</span></label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend><label for="budget">You spend</label></legend>
          <div class="money"><span>$</span><input id="budget" type="number" inputMode="decimal" min={state.minBudget} max={state.maxBudget} step="any" required value={budget} onInput={(e) => setBudget(e.currentTarget.value)} /></div>
          <div class="choices small">
            {[5, 10, 25, 50, 100, 200].filter((v) => v >= state.minBudget && v <= state.maxBudget).map((v) => (
              <button key={v} type="button" aria-pressed={spend === v} onClick={() => setBudget(String(v))}>${v}</button>
            ))}
          </div>
        </fieldset>
        {limit.on && <LimitFields {...{ market, up, option, limit }} set={setLimit} />}
        {limit.on ? (valid ? refused && <p class="hint">{refused}</p> : <p class="hint">Enter an amount between ${state.minBudget} and ${state.maxBudget}.</p>) : option && q ? (
          <>
            <PayoffChart option={option} spot={q.spot} symbol={market.symbol} usual={usualMove(market, q, state.now)} />
            <dl class="summary">
              <div><dt>Chance of a profit</dt><dd>about {Math.round(q.chance * 100)}%</dd></div>
              <div><dt>You profit {up ? "above" : "below"}</dt><dd>{price(option.breakEven, option.strike)}</dd></div>
              <div><dt>Most you can get back</dt><dd>{usd(option.max)}</dd></div>
              <div><dt>Most you can lose</dt><dd>{usd(option.cost)}</dd></div>
              <div><dt>Our fee, included</dt><dd>{usd(option.cost * (1 - 1 / (1 + q.markup)))}</dd></div>
              <div><dt>Ends</dt><dd>{date(Number(q.quote.expiry))}</dd></div>
            </dl>
          </>
        ) : <p class="placeholder">{!valid ? `Enter an amount between $${state.minBudget} and $${state.maxBudget}.` : refused ?? "Getting a price."}</p>}
        {account.address && account.gas === 0n && <p class="hint">You need a little ETH on {net.name} for network fees. <a href={net.getGas} target="_blank" rel="noopener">Get some</a>.</p>}
        <button class="buy" type="submit" disabled={buy.disabled}>{buy.label}</button>
        <p class={`note${buy.note?.bad ? " bad" : ""}`} role="status">{buy.note?.text}</p>
        <p class="hint">We hedge what we sell on <Nado>Nado</Nado>. Your payout is held by the contract on Ink.</p>
      </form>
    </main>
  );
}

// "Counts from" is the strike. For an option picked in Pro it is not where the price stood when it was bought.
const COLUMNS = {
  open: ["Market", "Direction", "Counts from", "Profit from", "Spent", "Worth now", "Top payout", "Ends in", ""],
  finished: ["Market", "Direction", "Counts from", "Ended at", "Spent", "Got back", "Result"],
  everyone: ["Market", "Direction", "Bought", "Counts from", "Spent", "Result"],
};

function OptionTable({ options, now, kind, empty }: { options: Option[] | null; now: number; kind: keyof typeof COLUMNS; empty: string }) {
  if (!options) return <p class="empty">Loading.</p>;
  if (options.length === 0) return <p class="empty">{empty}</p>;
  const columns = COLUMNS[kind];
  const cells = (o: Option): ComponentChildren[] => {
    const result = o.closed ? <span class={o.payout! >= o.cost ? "up" : "down"}>{signed(o.payout! - o.cost)}</span> : null;
    const ended = o.cashedOut ? "Cashed out" : o.settlementPrice === null ? "Refunded" : price(o.settlementPrice, o.strike);
    const left = o.expiry > now ? span(o.expiry - now) : "Paying out";
    const head = [<b>{o.market}</b>, <span class={`side ${o.up ? "up" : "down"}`}>{o.up ? "Up" : "Down"}</span>];
    if (kind === "everyone") return [...head, o.openedAt ? `${span(now - o.openedAt)} ago` : "–", price(o.strike), usd(o.cost), result ?? (o.expiry > now ? `Ends in ${left}` : left)];
    if (kind === "finished") return [...head, price(o.strike), ended, usd(o.cost), usd(o.payout!), result];
    return [...head, price(o.strike), price(o.breakEven, o.strike), usd(o.cost), <span class={o.value! >= o.cost ? "up" : "down"}>{usd(o.value!)}</span>, usd(o.max), left,
      <a class="quiet watch" href={`#/bet/${o.id}`}>{o.cashOut === null ? "Watch live" : "Cash out"}</a>];
  };
  return (
    <div class="table">
      <table>
        <thead><tr>{columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{options.map((o) => <tr key={o.id}>{cells(o).map((c, i) => <td key={i} data-label={columns[i]}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function SimplePortfolio({ account, options, state, connect }: { account: Account; options: Option[] | null; state: State; connect: () => void }) {
  if (!account.address) {
    return (
      <Page title="Portfolio">
        <div class="blank"><p>Connect a wallet to see what you own and how your options did.</p><button class="solid" type="button" onClick={connect}>Connect wallet</button></div>
      </Page>
    );
  }
  const open = options?.filter((o) => !o.closed) ?? [];
  const done = options?.filter((o) => o.closed) ?? [];
  const sum = (list: Option[], f: (o: Option) => number) => list.reduce((a, o) => a + f(o), 0);
  const result = sum(done, (o) => o.payout! - o.cost);
  return (
    <Page title="Portfolio">
      <div class="tiles">
        <Tile label={network(state).dollars} value={account.balance === null ? "–" : usd(account.balance)} />
        <Tile label="Open options are worth" value={usd(sum(open, (o) => o.value!))} note={open.length ? `You spent ${usd(sum(open, (o) => o.cost))}` : "None open"} />
        <Tile label="Finished options" value={done.length ? <span class={result >= 0 ? "up" : "down"}>{signed(result)}</span> : "–"} note={done.length ? `${done.filter((o) => o.payout! > o.cost).length} of ${done.length} made a profit` : "None finished yet"} />
      </div>
      <h2>Open</h2>
      <OptionTable options={options && open} now={state.now} kind="open" empty="Nothing open right now." />
      <Orders account={account} state={state} />
      <p class="fine">"Worth now" is an estimate. Cashing out early pays 3% less than that, to cover the cost of closing it.</p>
      <h2>Finished</h2>
      <OptionTable options={options && done} now={state.now} kind="finished" empty="Options appear here once they end." />
    </Page>
  );
}

export function SimpleReserve({ state }: { state: State }) {
  const total = state.freeReserve + state.locked;
  const used = total ? state.locked / total : 0;
  return (
    <Page title="Reserve" lead="This is the money that pays winners. When someone buys, their top payout is set aside here and nobody can withdraw it until the option ends.">
      <div class="tiles">
        <Tile label="Total in the contract" value={usd(total, 0)} />
        <Tile label="Set aside for open options" value={usd(state.locked, 0)} note={`${(used * 100).toFixed(1)}% of the total`} />
        <Tile label="Options sold" value={state.totals.sold.toLocaleString("en-US")} note={`${state.totals.open} open`} />
        <Tile label="Paid to buyers" value={usd(state.totals.paidOut)} note={`They spent ${usd(state.totals.spent)}`} />
      </div>
      <div class="meter" role="img" aria-label={`${(used * 100).toFixed(1)}% of the reserve is set aside`}><i style={{ width: `${used * 100}%` }} /></div>
      <h2>Protection on Nado</h2>
      <p class="fine">For each market, the app aims to hold a position on the Nado exchange that gains when buyers win. Small gaps are normal: it only trades when the gap is worth the fee. If Nado refuses a trade, buyers are still paid from the money set aside.</p>
      <div class="table">
        <table>
          <thead><tr>{["Market", "Options cover", "Position wanted", "Position held", "Status"].map((c) => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>
            {state.markets.map((m) => (
              <tr key={m.symbol}>
                <td data-label="Market"><b>{m.symbol}</b></td>
                <td data-label="Options cover">{m.sold ? usd(m.sold, 0) : "–"}</td>
                <td data-label="Position wanted">{m.sold ? amount(m.target) : "–"}</td>
                <td data-label="Position held">{m.position ? amount(m.position) : "–"}</td>
                <td data-label="Status"><Protection market={m} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p class="fine">Contract: <a href={`${network(state).explorer}/address/${state.desk}`} target="_blank" rel="noopener">{short(state.desk)}</a></p>
    </Page>
  );
}

export function SimpleHow({ state }: { state: State }) {
  const net = network(state);
  const lengths = state.days.filter((d) => EASY.includes(d));
  return (
    <Page title="How it works" class="prose">
      <ol>
        <li><h2>You pick a direction</h2><p>Choose a market, say whether its price will go up or down, and pick when it ends: in {lengths.slice(0, -1).join(", ")} or {lengths.at(-1)} days. Stocks and gold always end while New York is trading, so those can run a few days longer over a weekend.</p></li>
        <li><h2>You choose what to spend</h2><p>That amount is the most you can lose. You see the price you need and what you could get back before you buy.</p></li>
        <li><h2>Your payout is set aside</h2><p>The contract puts your top payout, up to five times what you spent, to one side. The app also tries to take a matching position on the Nado exchange, which earns money when you win and covers the cost of paying you.</p></li>
        <li><h2>It ends and pays you</h2><p>At the end, the contract reads the last published price and sends any winnings to your wallet. You do not have to claim anything.</p></li>
      </ol>
      <h2>Good to know</h2>
      <dl>
        <dt>Is this a real options app?</dt><dd>Yes. "Up" is a call option and "Down" is a put option. The payout is capped, which traders call a spread, and each one settles once, in dollars, when it ends.</dd>
        <dt>What is Pro?</dt><dd>The same app with everything on show: every strike, the prices to buy and sell back, the Greeks and Nado's order book. What you buy in one shows up in the other. Switch at the top whenever you like.</dd>
        <dt>What does Nado do?</dt><dd>Nado is an exchange on Ink. Our live prices, charts and volatility come from its data, and we trade there to cover what we sell.{!net.real && " While this app is on a test network, those trades go to Nado's test exchange."}</dd>
        <dt>Can I lose more than I spend?</dt><dd>No.</dd>
        <dt>If I pick the right direction, do I always make money?</dt><dd>No. The price has to end past your "profit from" price. A smaller move your way gives back only part of what you spent.</dd>
        <dt>Can I cash out early?</dt><dd>Yes, until {state.cashOutStop / 60} minutes before the end. You get what it is worth at that moment, less 3%.</dd>
        <dt>Can it close by itself?</dt><dd>Yes. Open one of your options and choose "Close it by itself". Set an amount to take as profit, an amount to stop a loss at, or both. You can switch your phone off.</dd>
        <dt>Can I wait for a better price?</dt><dd>Yes. Choose "At my price" when you buy. Your money waits in the contract, and it buys when the market gets there. You can cancel at any time.</dd>
        <dt>What are challenges?</dt><dd>Bets between two people. You both put in the same amount, and whoever is right about the direction takes it all{state.challenges.feeBps ? `, less ${state.challenges.feeBps / 100}% of the pot` : ""}. The app's own money is not involved. The clock starts at the first price published at least 30 seconds after someone joins. If the price ends exactly where it started, or no price is published, you both get your money back.</dd>
        <dt>What does it cost?</dt><dd>The price includes a fee of 15% to 35%, which pays for running the protection. It is higher for stocks because they jump more. You see the exact amount before you buy.</dd>
        <dt>Why can I not always bet on a stock?</dt><dd>Stocks can jump a lot on the night a company reports its results. Options that would run through those nights are paused.</dd>
        <dt>Where do final prices come from?</dt><dd>{finalPrices(state)}</dd>
        <dt>Is this real money?</dt><dd>{net.real ? "Yes. " : "No. It runs on a test network with fake money. "}{checked(state)}</dd>
      </dl>
    </Page>
  );
}
