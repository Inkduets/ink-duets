import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createWalletClient, http, isAddress, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, config, hedger, pub } from "./chain.ts";
import { HEDGE_SLIPPAGE, MARKETS, NETWORK, REAL } from "./config.ts";
import * as nado from "./nado.ts";

// Takes money back out of the reserve and out of Nado. Shows where it all is when given nothing to do, and
// only tries things out unless told "--send".
const HELP = `  take-out reserve <dollars or all> <your wallet>   from the reserve
  take-out nado <dollars or all> <your wallet>      from the account on Nado
  take-out close                                    closes trades on Nado that no option needs any more
Add --send to really do it.`;
/** Kept on Nado for every dollar of open trades, so that taking money out never gets them closed by force. */
const KEEP = 0.2;

const abi = parseAbi([
  "function freeReserve() view returns (uint256)",
  "function locked() view returns (uint256)",
  "function lockedIn(uint256 marketId) view returns (uint256)",
  "function usd() view returns (address)",
  "function withdraw(address to, uint256 amount)",
  "function balanceOf(address) view returns (uint256)",
  "error ReserveTooLow()",
]);
const desk = { address: config.desk, abi } as const;
const money = (n: bigint) => `$${(Number(n) / 1e6).toFixed(2)}`;
const held = (usd: Address, who: Address) => pub.readContract({ address: usd, abi, functionName: "balanceOf", args: [who] });

const really = process.argv.includes("--send");
const [what, much, to] = process.argv.slice(2).filter((a) => a !== "--send");

if ((await pub.getChainId()) !== NETWORK.id) throw new Error(`RPC_URL is not ${NETWORK.name}`);
const [free, locked, usd] = await Promise.all([
  pub.readContract({ ...desk, functionName: "freeReserve" }),
  pub.readContract({ ...desk, functionName: "locked" }),
  pub.readContract({ ...desk, functionName: "usd" }),
]);

/** Open trades on Nado, or null when the account was never funded. */
async function trades() {
  const all = await nado.positions(config.gateway, hedger.address);
  if (!all) return null;
  const open = [...all].filter(([, amount]) => amount !== 0n);
  const prices = open.length ? await nado.indexPrices(config.archive, open.map(([id]) => id)) : new Map();
  return open.map(([productId, amount]) => {
    const spot = prices.get(productId)?.price;
    if (!spot) throw new Error(`no price for product ${productId} on Nado, try again`);
    const marketId = MARKETS.findIndex((m) => m.productId === productId);
    return { productId, amount, spot, marketId, name: MARKETS[marketId]?.symbol ?? `product ${productId}`, dollars: (Number(amount) / 1e18) * spot };
  });
}

function destination(): Address {
  if (!to || !isAddress(to)) throw new Error(`that is not a wallet address\n${HELP}`);
  const wrong = [zeroAddress, config.desk, config.challenges, usd, NETWORK.usd, NETWORK.nado].some((a) => a.toLowerCase() === to.toLowerCase());
  if (wrong) throw new Error("money sent to that address would be lost or come straight back");
  return to;
}

function dollars(most: bigint): bigint {
  const n = much === "all" ? most : /^\d+(\.\d{1,6})?$/.test(much ?? "") ? BigInt(Math.round(Number(much) * 1e6)) : 0n;
  if (n <= 0n) throw new Error(much === "all" ? "there is nothing to take out" : `say how many dollars, or all\n${HELP}`);
  if (n > most) throw new Error(`only ${money(most)} can be taken out right now`);
  return n;
}

async function arrived(token: Address, who: Address, before: bigint, amount: bigint) {
  for (const end = Date.now() + 300_000; Date.now() < end; await new Promise((r) => setTimeout(r, 3000))) {
    if ((await held(token, who).catch(() => 0n)) >= before + amount) return true;
  }
  return false;
}

/** What may leave Nado now, with enough left behind for the trades that stay open. */
async function outOfNado() {
  const open = await trades();
  if (!open) return null;
  const { most, fee } = await nado.withdrawable(config.gateway, hedger.address);
  const keep = BigInt(Math.ceil(open.reduce((sum, t) => sum + Math.abs(t.dollars), 0) * KEEP * 1e6));
  return { open, fee, most: most > keep ? most - keep : 0n };
}

if (!what) {
  const there = await outOfNado();
  console.log(`Reserve: ${money(free)} can be taken out, ${money(locked)} is set aside for open options`);
  if (!there) console.log("Nado: nothing was ever put in");
  else {
    console.log(`Nado: ${money(there.most)} can be taken out, for a fee of ${money(there.fee)}`);
    for (const t of there.open) console.log(`  open trade: ${t.name} ${t.dollars > 0 ? "up" : "down"} $${Math.abs(t.dollars).toFixed(2)}`);
  }
  console.log(`Hedge wallet, not yet on Nado: ${money(await held(NETWORK.usd, hedger.address))}\n\n${HELP}`);
} else if (what === "reserve") {
  const [who, amount] = [destination(), dollars(free)];
  // The owner's key is never on the server, so this only works on the computer that has it.
  const owner = privateKeyToAccount(REAL ? (readFileSync(`${homedir()}/.ink-duets-owner/key`, "utf8").trim() as Hex) : config.key);
  const { request } = await pub.simulateContract({ ...desk, functionName: "withdraw", args: [who, amount], account: owner });
  if (really) {
    const wallet = createWalletClient({ chain, account: owner, transport: http(config.rpcUrl) });
    const receipt = await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
    if (receipt.status !== "success") throw new Error("the network refused it, nothing was moved");
  }
  console.log(`${really ? "Sent" : "Would send"} ${money(amount)} from the reserve to ${who}`);
} else if (what === "nado") {
  const who = destination();
  const there = await outOfNado();
  if (!there) throw new Error("nothing was ever put into Nado");
  const amount = dollars(there.most);
  if (really) {
    const before = await held(NETWORK.usd, who);
    await nado.withdraw(config.gateway, NETWORK.nado, hedger, amount, who);
    console.log("Nado accepted it. Waiting for the money to arrive");
    if (!(await arrived(NETWORK.usd, who, before, amount))) console.log("Not there yet. Nado can take up to 30 minutes when the network is busy. Do not send it again");
    else console.log(`Arrived: ${money(amount)} from Nado at ${who}`);
  } else console.log(`Would send ${money(amount)} from Nado to ${who}, for a fee of ${money(there.fee)}`);
} else if (what === "close") {
  const [open, products] = await Promise.all([trades(), nado.products(config.gateway)]);
  if (!open?.length) console.log("There are no open trades on Nado");
  for (const t of open ?? []) {
    const needed = t.marketId >= 0 && (await pub.readContract({ ...desk, functionName: "lockedIn", args: [BigInt(t.marketId)] })) > 0n;
    if (needed) { console.log(`${t.name}: left open, it protects options that are still running`); continue; }
    const size = `${t.name} ${t.dollars > 0 ? "up" : "down"} $${Math.abs(t.dollars).toFixed(2)}`;
    if (!really) { console.log(`Would close ${size}`); continue; }
    const limit = t.spot * (t.amount > 0n ? 1 - HEDGE_SLIPPAGE : 1 + HEDGE_SLIPPAGE);
    const { priceIncrement } = products.get(t.productId)!;
    await nado.placeOrder(config.gateway, hedger, t.productId, nado.buildOrder({ owner: hedger.address, amount: -t.amount, limit, priceIncrement, now: Date.now(), reduceOnly: true }));
    const left = (await nado.positions(config.gateway, hedger.address))?.get(t.productId) ?? 0n;
    console.log(left === 0n ? `Closed ${size}` : `${t.name}: not fully closed, try again`);
  }
} else throw new Error(`unknown: ${what}\n${HELP}`);
