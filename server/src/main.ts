import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname } from "node:path";
import { formatEther, parseEther } from "viem";
import { expiryFor, reportsBetween } from "./calendar.ts";
import { account, config, loop, message, pub } from "./chain.ts";
import * as bets from "./challenges.ts";
import * as cfg from "./config.ts";
import * as desk from "./desk.ts";
import { cache, limiter } from "./limits.ts";
import * as nado from "./nado.ts";
import { cashOut, market, MAX_RUN, quote, Refused } from "./offers.ts";
import * as orders from "./orders.ts";
import { chainRows } from "./strikes.ts";

const { markets, status } = desk;

/** Every strike on sale in one market, for each length. */
function chain(params: URLSearchParams) {
  const m = market(params);
  const wait = desk.notReady(m);
  if (wait) throw new Refused(wait);
  return cfg.DAYS.map((days) => {
    const expiry = expiryFor(status.now, days, m.marketHours);
    const closed = !expiry || expiry - status.now > MAX_RUN ? "The market is closed around then."
      : reportsBetween(m.reports, status.now, expiry) ? `${m.name} may report results before then, so nothing is sold.` : null;
    return { days, expiry, closed, rows: closed ? [] : chainRows({ spot: m.spot, vol: m.vol, now: status.now, expiry: expiry! }, m) };
  });
}

/** Length in seconds, and how long an answer stays good. */
const INTERVALS: Record<string, [number, number]> = {
  "1m": [60, 10_000], "5m": [300, 20_000], "15m": [900, 30_000], "1h": [3600, 60_000], "4h": [14400, 120_000], "1d": [86400, 300_000],
};
const charts = cache<nado.Candle[]>(15_000, 3600_000);

function candles(params: URLSearchParams) {
  const m = market(params);
  const interval = params.get("interval") ?? "1h";
  const known = Object.hasOwn(INTERVALS, interval) ? INTERVALS[interval] : null;
  if (!known) throw new Refused("Unknown interval");
  if (interval === "1h" && m.hourly.length) return m.hourly; // already loaded for pricing
  return charts(`${m.symbol}:${interval}`, known[1], () => nado.queued(() => nado.candles(config.archive, m.productId, known[0], 400)));
}

const books = cache<nado.Book>(5_000, 30_000);
const book = (params: URLSearchParams) => {
  const m = market(params);
  return books(m.symbol, 2_000, () => nado.book(config.bookSource, m.productId, 20));
};

/** The order in which the site lists them. */
const GROUPS = ["Crypto", "Commodities", "Stocks"];

function state() {
  const day = Date.now() / 1000 - 86400;
  const options = desk.allOptions();
  const finished = options.filter((o) => o.closed);
  return {
    now: status.now, chainId: cfg.CHAIN_ID, rpcUrl: config.publicRpcUrl, desk: config.desk, usd: status.usd, paused: status.paused,
    days: cfg.DAYS, minBudget: cfg.MIN_BUDGET, maxBudget: cfg.MAX_BUDGET,
    freeReserve: Number(status.freeReserve) / 1e6, locked: Number(status.locked) / 1e6,
    totals: {
      sold: options.length,
      open: options.length - finished.length,
      spent: options.reduce((a, o) => a + Number(o.premium), 0) / 1e6,
      paidOut: finished.reduce((a, o) => a + (o.payout ?? 0), 0),
    },
    funded: desk.funded(), cashOutStop: cfg.CASH_OUT_STOP, challenges: { address: config.challenges, ...bets.terms },
    markets: markets.filter((m) => m.spot > 0 && !m.retired).sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group)).map((m) => {
      const recent = m.hourly.filter((c) => c[0] + 3600 > day);
      const before = m.hourly.findLast((c) => c[0] + 3600 <= day)?.[4] ?? recent[0]?.[1] ?? m.spot;
      return {
        id: m.id, symbol: m.symbol, name: m.name, open: m.open, betsOpen: m.betsOpen, stale: !desk.fresh(m), group: m.group, settledBy: m.feed.kind, spot: m.spot, vol: m.vol,
        change: m.spot / before - 1,
        high: Math.max(m.spot, ...recent.map((c) => c[2])),
        low: Math.min(m.spot, ...recent.map((c) => c[3])),
        spark: [before, ...recent.map((c) => c[4]).slice(0, -1), m.spot],
        funding: m.funding, sold: m.sold, target: m.target, position: m.position, hedgeError: m.hedgeError,
      };
    }),
  };
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const isTeam = (req: IncomingMessage) => config.teamKey !== null && timingSafeEqual(digest(String(req.headers["x-team-key"] ?? "")), digest(config.teamKey));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".mjs": "text/javascript; charset=utf-8",
};
const DIST = new URL("../../web/dist/", import.meta.url);

async function serveFile(path: string, res: ServerResponse) {
  const file = new URL(`.${path === "/" ? "/index.html" : path}`, DIST);
  if (!file.href.startsWith(DIST.href)) return void res.writeHead(404).end();
  try {
    const body = await readFile(file);
    const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    res.writeHead(200, { "content-type": TYPES[extname(file.pathname)] ?? "application/octet-stream", "cache-control": cache }).end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
}

const json = (res: ServerResponse, code: number, body: unknown) =>
  res
    .writeHead(code, { "content-type": "application/json", "cache-control": "no-store" })
    .end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? String(v) : v)));

// Behind a proxy every visitor has the proxy's address, so then the last address it added is used.
const trustProxy = process.env.TRUST_PROXY === "1";
const visitor = (req: IncomingMessage) =>
  (trustProxy && String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim()) || req.socket.remoteAddress || "unknown";
const requests = limiter(15, 90);
const signatures = limiter(2, 20);
const SIGNED = new Set(["/api/quote", "/api/cashout"]);
const teamTries = limiter(1, 10);

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET") return json(res, 405, { error: "GET only" });
    if (url.pathname.startsWith("/api/")) {
      const who = visitor(req);
      if (!requests(who) || (SIGNED.has(url.pathname) && !signatures(who))) return json(res, 429, { error: "Too many requests, wait a few seconds" });
      if (!ready && url.pathname !== "/api/team") return json(res, 503, { error: "Starting up, try again in a few seconds" });
    }
    switch (url.pathname) {
      case "/api/team":
        if (!teamTries(visitor(req))) return json(res, 429, { error: "Too many tries, wait a few seconds" });
        return isTeam(req) ? json(res, 200, { ok: true }) : json(res, 401, { error: "Wrong password" });
      case "/api/state": return json(res, 200, state());
      case "/api/quote": return json(res, 200, await quote(url.searchParams));
      case "/api/chain": return json(res, 200, chain(url.searchParams));
      case "/api/book": return json(res, 200, await book(url.searchParams));
      case "/api/candles": return json(res, 200, await candles(url.searchParams));
      case "/api/cashout": return json(res, 200, await cashOut(url.searchParams.get("id")));
      case "/api/challenges": {
        // The newest ones, and every one this visitor is part of.
        const who = (url.searchParams.get("who") ?? "").toLowerCase();
        const newest = bets.all.length - 200;
        const theirs = (c: bets.Challenge) => who !== "" && [c.maker, c.taker, c.opponent].some((a) => a.toLowerCase() === who);
        return json(res, 200, bets.all.filter((c, i) => i >= newest || theirs(c)).map(bets.describe).reverse());
      }
      case "/api/challenge": {
        const c = bets.all[Number(url.searchParams.get("id") ?? NaN)];
        return json(res, 200, { challenge: c ? bets.describe(c) : null });
      }
      case "/api/option": {
        const o = desk.allOptions().find((o) => o.key === url.searchParams.get("id"));
        return json(res, 200, { option: o ? desk.describe(o) : null });
      }
      case "/api/trades": return json(res, 200, desk.allOptions().slice(-30).reverse().map(desk.describe));
      case "/api/options": {
        const buyer = (url.searchParams.get("buyer") ?? "").toLowerCase();
        return json(res, 200, desk.allOptions().filter((o) => o.buyer.toLowerCase() === buyer).reverse().map(desk.describe));
      }
      case "/api/orders": {
        const buyer = (url.searchParams.get("buyer") ?? "").toLowerCase();
        return json(res, 200, orders.all.filter((o) => o.buyer.toLowerCase() === buyer).map(orders.describe).reverse());
      }
      default: return await serveFile(url.pathname, res);
    }
  } catch (e) {
    if (e instanceof Refused) return json(res, 400, { error: e.message });
    console.error(`request: ${message(e)}`);
    return json(res, 500, { error: "Something went wrong" });
  }
});

let ready = false;
server.listen(config.port, config.host, () => console.log(`${cfg.NETWORK.name}: listening on http://${config.host}:${config.port}`));
while (!ready) {
  try {
    await desk.init();
    await bets.refresh();
    ready = true;
  } catch (e) {
    console.error(`starting: ${message(e)}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}
// Each of these runs on its own. The first five need only the network: people are paid even if Nado is down.
loop("clock", 3, desk.refreshClock);
loop("desk", 3, desk.refreshDesk);
loop("settlement", 5, desk.settleExpired);
loop("challenges", 3, bets.refresh);
loop("challenge results", 3, bets.advance);
loop("orders", 3, orders.refresh);
loop("filling orders", 3, orders.fill);
loop("exits", 3, orders.closeReached);
loop("test feeds", 3, () => desk.publishTestFeeds(bets.all));
loop("Nado feeds", 3, () => desk.recordNadoPrices(bets.all));
loop("last prices", 0.5, () => desk.recordLastSeconds(bets.all));
loop("prices", 3, desk.refreshPrices, true);
loop("history", 120, desk.refreshHistory, true);
loop("funding", 300, desk.refreshFunding, true);
loop("hedge", 15, desk.hedge);
loop("network fees", 600, async () => {
  // Without these nobody is paid, so say it early.
  const left = await pub.getBalance({ address: account.address });
  if (left < parseEther("0.0005")) console.error(`network fees: only ${formatEther(left)} ETH left in ${account.address}`);
}, true);
