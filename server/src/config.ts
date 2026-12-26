import type { REPORTS } from "./calendar.ts";
import { getAddress, isHex, type Address, type Hex } from "viem";

/** Real money. Set NETWORK=mainnet for it. */
export const REAL = process.env.NETWORK === "mainnet";
/** `nado` is its contract that takes deposits, `usd` the dollar it takes. */
export const NETWORK = REAL
  ? { id: 57073, name: "Ink", rpc: "https://rpc-gel.inkonchain.com", gateway: "https://gateway.prod.nado.xyz/v1", nado: "0x05ec92D78ED421f3D3Ada77FFdE167106565974E", usd: "0x0200C29006150606B650577BBE7B6248F58470c1" } as const
  : { id: 763373, name: "Ink Sepolia", rpc: "https://rpc-gel-sepolia.inkonchain.com", gateway: "https://gateway.test.nado.xyz/v1", nado: "0x698D87105274292B5673367DEC81874Ce3633Ac2", usd: "0x60F50F902b2E91aef7D6c700Eb22599e297fa86F" } as const;
export const CHAIN_ID = NETWORK.id;
export const PAYOUT_MULTIPLE = 5;
export const MIN_BUDGET = 5;
export const MAX_BUDGET = REAL ? 50 : 200;
export const DAYS = [1, 2, 3, 4, 5, 7];
export const QUOTE_SECONDS = 45;
/** Refuse to quote when Nado's index and the settlement feed disagree by more than this. */
export const MAX_FEED_GAP = 0.01;
/** Nothing is sold, published, hedged or bought back on a price older than this. */
export const MAX_SPOT_AGE = 15;
/** Nor sold on a volatility older than this. */
export const MAX_VOL_AGE = 1800;
/** No prices are signed while the network's clock is this far behind the real one, because it has stopped. */
export const MAX_CHAIN_LAG = 60;
/** Test feeds are rewritten once they are this far off, or this old. */
export const PUBLISH_GAP = 0.0025;
export const PUBLISH_SECONDS = 3600;
/** The same, for a feed that a running bet between two people depends on. */
export const BET_PUBLISH_GAP = 0.001;
export const BET_PUBLISH_SECONDS = 120;
/** Feeds that copy Nado's price cost fees to write, so they may drift further, well inside MAX_FEED_GAP. */
export const RECORD_GAP = 0.006;
/** Their price is copied this many seconds before an option or a bet ends. */
export const RECORD_BEFORE_END = 30;
/** And then every second from this many before it, because whoever copies last has seen the price first. */
export const RECORD_EVERY_SECOND = 6;
/** Kept from the model value when a buyer closes early. Covers undoing the hedge and price moves while they confirm. */
export const CASH_OUT_FEE = 0.03;
export const CASH_OUT_SECONDS = 30;
/** The contracts believe that there is no final price only after this long. */
export const REFUND_WAIT = 86400;
/** No early closing this close to the end, when value can jump faster than a wallet can confirm. */
export const CASH_OUT_STOP = 300;
/** Never price below this volatility, however quiet the last two weeks were. */
export const MIN_VOL = 0.2;
/** Sales stop when the hedge is this many dollars further off than the band below allows. */
export const MAX_HEDGE_GAP = 2500;
/** Rebalance once the hedge is off by this share of everything sold. */
export const HEDGE_BAND = 0.2;
export const HEDGE_SLIPPAGE = 0.01;

export interface MarketConfig {
  symbol: string;
  name: string;
  group: "Crypto" | "Stocks" | "Commodities";
  productId: number;
  strikeStep: number;
  /** Added to the model price. Set from what hedging cost in the backtest. */
  markup: number;
  /** Ends only while New York is open, because the price stands still otherwise. */
  marketHours: boolean;
  /** When the company reports results. */
  reports: keyof typeof REPORTS;
  /** Not offered any more. Kept so that the numbers of the others, and old results, stay right. */
  retired: boolean;
}

/** Index in this list is the market id in the contract. Only ever add to the end. */
const LISTED: (Omit<MarketConfig, "marketHours" | "reports" | "retired"> & Partial<MarketConfig>)[] = [
  { symbol: "BTC", name: "Bitcoin", group: "Crypto", productId: 2, strikeStep: 1, markup: 0.15 },
  { symbol: "ETH", name: "Ethereum", group: "Crypto", productId: 4, strikeStep: 0.1, markup: 0.15 },
  { symbol: "LINK", name: "Chainlink", group: "Crypto", productId: 74, strikeStep: 0.001, markup: 0.15, retired: true },
  { symbol: "SOL", name: "Solana", group: "Crypto", productId: 8, strikeStep: 0.01, markup: 0.15 },
  { symbol: "XRP", name: "XRP", group: "Crypto", productId: 10, strikeStep: 0.0001, markup: 0.15, retired: true },
  { symbol: "HYPE", name: "Hyperliquid", group: "Crypto", productId: 16, strikeStep: 0.01, markup: 0.15 },
  { symbol: "DOGE", name: "Dogecoin", group: "Crypto", productId: 52, strikeStep: 0.00001, markup: 0.15, retired: true },
  { symbol: "GOLD", name: "Gold", group: "Commodities", productId: 28, strikeStep: 0.1, markup: 0.25 },
  { symbol: "SPY", name: "S&P 500", group: "Stocks", productId: 100, strikeStep: 0.01, markup: 0.35 },
  { symbol: "QQQ", name: "Nasdaq 100", group: "Stocks", productId: 98, strikeStep: 0.01, markup: 0.3 },
  { symbol: "NVDA", name: "Nvidia", group: "Stocks", productId: 112, strikeStep: 0.01, markup: 0.35, reports: "nvidia" },
  { symbol: "TSLA", name: "Tesla", group: "Stocks", productId: 114, strikeStep: 0.01, markup: 0.25, reports: "most" },
  { symbol: "AAPL", name: "Apple", group: "Stocks", productId: 102, strikeStep: 0.01, markup: 0.25, reports: "most" },
  { symbol: "GOOGL", name: "Google", group: "Stocks", productId: 106, strikeStep: 0.01, markup: 0.3, reports: "most" },
  { symbol: "META", name: "Meta", group: "Stocks", productId: 108, strikeStep: 0.01, markup: 0.25, reports: "most" },
  { symbol: "AMZN", name: "Amazon", group: "Stocks", productId: 104, strikeStep: 0.01, markup: 0.25, reports: "most" },
  { symbol: "MSFT", name: "Microsoft", group: "Stocks", productId: 110, strikeStep: 0.01, markup: 0.25, reports: "most" },
  { symbol: "AMD", name: "AMD", group: "Stocks", productId: 126, strikeStep: 0.01, markup: 0.3, reports: "most" },
  { symbol: "ZEC", name: "Zcash", group: "Crypto", productId: 18, strikeStep: 0.1, markup: 0.15 },
  { symbol: "LIT", name: "Lighter", group: "Crypto", productId: 36, strikeStep: 0.0001, markup: 0.15 },
  { symbol: "VVV", name: "Venice", group: "Crypto", productId: 124, strikeStep: 0.01, markup: 0.15 },
  { symbol: "ANT", name: "Anthropic", group: "Stocks", productId: 192, strikeStep: 0.01, markup: 0.35, reports: "newcomer" },
  { symbol: "MU", name: "Micron", group: "Stocks", productId: 136, strikeStep: 0.01, markup: 0.25, reports: "micron" },
  { symbol: "SPCX", name: "SpaceX", group: "Stocks", productId: 140, strikeStep: 0.01, markup: 0.3, reports: "newcomer" },
  { symbol: "SNDK", name: "SanDisk", group: "Stocks", productId: 138, strikeStep: 0.01, markup: 0.35, reports: "most" },
  { symbol: "AVGO", name: "Broadcom", group: "Stocks", productId: 128, strikeStep: 0.01, markup: 0.35, reports: "broadcom" },
];
export const MARKETS: MarketConfig[] = LISTED.map((m) => ({ marketHours: m.group !== "Crypto", reports: "none" as const, retired: false, ...m }))
  // The real network never had the retired ones, so its numbers leave them out.
  .filter((m) => !REAL || !m.retired);

export interface Config {
  rpcUrl: string;
  /** What browsers use. Never the private one above, which may contain a key. */
  publicRpcUrl: string;
  desk: Address;
  challenges: Address;
  /** A replaced contract that still has open options to hedge and pay out. */
  oldDesk: Address | null;
  /** Opens the Reserve page. Without it nobody can. */
  teamKey: string | null;
  /** Pays network fees and settles. Cannot sign prices or move the reserve if the two below and the owner are separate. */
  key: Hex;
  /** Signs prices. */
  quoterKey: Hex;
  /** Holds the account on Nado. */
  hedgeKey: Hex;
  /** Orders go here. */
  gateway: string;
  /** Prices and history are read from here. Public mainnet data. */
  archive: string;
  /** The live order book is read from here. Public mainnet data. */
  bookSource: string;
  host: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set, see .env.example`);
    return v;
  };
  const secret = (name: string, fallback?: Hex): Hex => {
    const v = fallback ? env[name] || fallback : need(name);
    if (!isHex(v) || v.length !== 66) throw new Error(`${name} must be a 32-byte hex key`);
    return v;
  };
  if (env.TEAM_KEY && env.TEAM_KEY.length < 12) throw new Error("TEAM_KEY must have at least 12 characters");
  const key = secret("OPERATOR_KEY");
  const quoterKey = secret("QUOTER_KEY", REAL ? undefined : key);
  const hedgeKey = secret("HEDGE_KEY", REAL ? undefined : key);
  if (REAL && new Set([key, quoterKey, hedgeKey]).size < 3) throw new Error("with real money the three keys must be different");
  return {
    rpcUrl: env.RPC_URL || NETWORK.rpc,
    publicRpcUrl: env.PUBLIC_RPC_URL || NETWORK.rpc,
    desk: getAddress(need("DESK_ADDRESS")),
    challenges: getAddress(need("CHALLENGES_ADDRESS")),
    oldDesk: env.OLD_DESK_ADDRESS ? getAddress(env.OLD_DESK_ADDRESS) : null,
    teamKey: env.TEAM_KEY || null,
    key,
    quoterKey,
    hedgeKey,
    gateway: env.NADO_GATEWAY || NETWORK.gateway,
    archive: env.NADO_ARCHIVE || "https://archive.prod.nado.xyz/v1",
    bookSource: env.NADO_BOOK || "https://gateway.prod.nado.xyz/v1",
    host: env.HOST || "127.0.0.1",
    port: Number(env.PORT || 8787),
  };
}
