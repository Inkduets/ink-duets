/**
 * Plays the mainnet version against a private copy of Ink: the real dollar, the real Nado contract and the
 * script that will deploy it. Opens with an empty reserve, then funds it. Needs what rehearsal.ts needs.
 * Nothing here touches the real network, and the Nado account it uses does not exist, so no order is ever placed.
 */
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium, type Page } from "playwright-core";
import { createPublicClient, createWalletClient, encodeAbiParameters, http, keccak256, numberToHex, parseAbi, toHex, type Address, type Hex } from "viem";
import { english, generateMnemonic, mnemonicToAccount } from "viem/accounts";
import { feedAbi, nadoFeedAbi, deskAbi } from "../server/src/abi.ts";
import * as nado from "../server/src/nado.ts";

const RPC = "http://127.0.0.1:8547";
const PORT = "8798";
const SITE = `http://localhost:${PORT}`;
const USD: Address = "0x0200C29006150606B650577BBE7B6248F58470c1";
const NADO: Address = "0x05ec92D78ED421f3D3Ada77FFdE167106565974E";
/** Where Nado's contract keeps its count of writes and its prices, from its verified source. */
const [WRITES, PRICES] = [163n, 173n];
/** Fresh every time: on the real network, bots have taken over the wallets of well-known test phrases. */
const MNEMONIC = generateMnemonic(english);
const SHOTS = process.env.SHOTS ?? join(tmpdir(), "ink-mainnet-rehearsal");
mkdirSync(SHOTS, { recursive: true });

const root = new URL("..", import.meta.url).pathname;
const person = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });
const [owner, ann, ben, operator, signer, hedger] = [0, 1, 2, 3, 4, 5].map(person);
const keyOf = (p: typeof owner) => toHex(p.getHdKey().privateKey!);
const pub = createPublicClient({ transport: http(RPC), pollingInterval: 200 });
const usdAbi = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const balance = async (a: Address) => Number(await pub.readContract({ address: USD, abi: usdAbi, functionName: "balanceOf", args: [a] })) / 1e6;
const cents = (n: number) => Math.round(n * 100) / 100;
const rpc = async (method: string, params: unknown[] = []) => {
  const r = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw Object.assign(new Error(r.error.message), r.error);
  return r.result;
};
const get = async (path: string) => (await fetch(`${SITE}/api/${path}`)).json();
async function until<T>(what: string, fn: () => Promise<T | false | null | undefined>, seconds = 60): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    const r = await fn().catch(() => null);
    if (r) return r;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out: ${what}`);
}
const wait = (seconds: number) => new Promise((r) => setTimeout(r, seconds * 1000));
const step = (text: string) => console.log(`✓ ${text}`);
const clock = async () => Number((await pub.getBlock()).timestamp);
const skip = async (seconds: number) => { await rpc("evm_increaseTime", [seconds]); await rpc("evm_mine"); };
const word = (n: bigint) => numberToHex(n, { size: 32 });
const store = (at: Address, slot: Hex, value: bigint) => rpc("anvil_setStorageAt", [at, slot, word(value)]);
const slotOf = (type: "address" | "uint32", k: any, slot: bigint) => keccak256(encodeAbiParameters([{ type }, { type: "uint256" }], [k, slot]));

const running: ChildProcess[] = [];
const run = (cmd: string, args: string[], env = {}) => {
  const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  running.push(p);
  let log = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (log = (log + d).slice(-8000)));
  return () => log;
};

/** Nado's live prices, with one market that this script can move. */
const ARCHIVE = "http://127.0.0.1:8799/v1";
const SOL = 8;
let solMoved = 1;
const archive = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  try {
    const live = await fetch("https://archive.prod.nado.xyz/v1", { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(15_000) });
    const answer: any = await live.json();
    const sol = JSON.parse(body).perp_prices ? answer[SOL] : null;
    if (sol) sol.index_price_x18 = String((BigInt(sol.index_price_x18) * BigInt(Math.round(solMoved * 1e6))) / 1_000_000n);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  } catch {
    res.writeHead(502).end("{}");
  }
}).listen(8799, "127.0.0.1");

/** On a copy Nado's own writer is missing, so its prices are carried over from the live exchange. */
let nadoRuns = true;
let writes = 0n;
async function keepNadoGoing(products: number[]) {
  const packed = BigInt((await pub.getStorageAt({ address: NADO, slot: word(WRITES) }))!);
  const rest = packed & ~((1n << 64n) - 1n);
  writes = packed & ((1n << 64n) - 1n);
  const beat = async () => {
    if (nadoRuns) {
      const prices = await nado.indexPrices(ARCHIVE, products);
      for (const [id, { price }] of prices) await store(NADO, slotOf("uint32", id, PRICES), BigInt(Math.round(price * 1e8)) * 10n ** 10n);
      await store(NADO, word(WRITES), rest | (writes += 1n));
    }
  };
  await beat();
  setInterval(() => void beat().catch(() => {}), 3000).unref();
}

async function open(browser: Awaited<ReturnType<typeof chromium.launch>>, who: Address, viewport = { width: 1360, height: 900 }) {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.on("pageerror", (e) => { errors.push(e.message); });
  await page.exposeFunction("walletRequest", async (method: string, params: any[]) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return { ok: [who] };
    if (method === "wallet_switchEthereumChain") { assert.equal(params[0].chainId, "0xdef1"); return { ok: null }; }
    try { return { ok: await rpc(method, params) }; } catch (e: any) { return { error: { message: e.message, code: e.code, data: e.data } }; }
  });
  await page.addInitScript(() => {
    (window as any).ethereum = {
      on() {}, removeListener() {},
      async request({ method, params }: any) {
        const r = await (window as any).walletRequest(method, params ?? []);
        if (r.error) throw Object.assign(new Error(r.error.message), r.error);
        return r.ok;
      },
    };
  });
  return page;
}
const errors: string[] = [];
const connect = async (page: Page) => {
  await page.locator("header button.solid").click();
  await page.locator("dialog button.row").first().click();
  await page.locator("header .wallet").waitFor();
};
const shot = (page: Page, name: string) => page.screenshot({ path: join(SHOTS, `m-${name}.png`), fullPage: true });
let serverLog = () => "";

try {
  run("anvil", ["--fork-url", "https://rpc-gel.inkonchain.com", "--chain-id", "57073", "--port", "8547", "--silent", "--mnemonic", MNEMONIC]);
  await until("anvil", () => pub.getBlockNumber());
  await rpc("anvil_setBalance", [owner.address, toHex(10n ** 16n)]);
  await rpc("anvil_setBalance", [operator.address, "0x0"]);
  const { stdout } = await promisify(execFile)("forge", ["script", "script/DeployInk.s.sol", "--rpc-url", RPC, "--broadcast", "--slow"], {
    cwd: `${root}contracts`, encoding: "utf8",
    env: { ...process.env, OWNER_KEY: keyOf(owner), OPERATOR_ADDRESS: operator.address, QUOTER_ADDRESS: signer.address, OPERATOR_FEES_WEI: String(3n * 10n ** 15n) },
  });
  const emptyDesk = stdout.match(/DESK_ADDRESS=(0x\w+)/)![1] as Address;
  const bets = stdout.match(/CHALLENGES_ADDRESS=(0x\w+)/)![1] as Address;
  assert.equal(await pub.getBalance({ address: operator.address }), 3n * 10n ** 15n);
  const cost = 10n ** 16n - 3n * 10n ** 15n - (await pub.getBalance({ address: owner.address }));
  // An empty options contract is replaced by a new one with the same markets and feeds.
  await rpc("anvil_setBalance", [owner.address, toHex(10n ** 18n)]);
  const setPaused = async (address: Address, paused: boolean) => {
    const hash = await createWalletClient({ account: owner, transport: http(RPC) }).writeContract({ address, abi: parseAbi(["function setPaused(bool)"]), functionName: "setPaused", args: [paused], chain: null });
    assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
  };
  await setPaused(emptyDesk, true);
  const replaced = await promisify(execFile)("forge", ["script", "script/ReplaceDesk.s.sol", "--rpc-url", RPC, "--broadcast", "--slow"], {
    cwd: `${root}contracts`, encoding: "utf8", env: { ...process.env, OWNER_KEY: keyOf(owner), DESK_ADDRESS: emptyDesk },
  });
  const desk = replaced.stdout.match(/DESK_ADDRESS=(0x\w+)/)![1] as Address;
  assert.notEqual(desk, emptyDesk);
  assert.equal(await pub.readContract({ address: desk, abi: deskAbi, functionName: "paused" }), true, "closed until the owner opens it");
  await setPaused(desk, false);
  await rpc("evm_setIntervalMining", [1]);
  // The copy asks for far higher fees than Ink does.
  await rpc("anvil_setBalance", [operator.address, toHex(10n ** 18n)]);
  step(`deployed 23 markets with the real script, for ${(Number(cost) / 1e18).toFixed(6)} ETH in fees`);

  // Hand out dollars by writing them into the real token.
  let dollars = -1n;
  for (let s = 0n; s < 200n && dollars < 0n; s++) {
    const slot = slotOf("address", ann.address, s);
    const old = BigInt((await pub.getStorageAt({ address: USD, slot }))!);
    await store(USD, slot, 1_000_000_000n);
    if ((await balance(ann.address)) === 1000) dollars = s;
    else await store(USD, slot, old);
  }
  assert.ok(dollars >= 0n, "found where USDT0 keeps balances");
  for (const p of [ben, owner]) await store(USD, slotOf("address", p.address, dollars), 5_000_000_000n);

  const log = run("node", ["server/src/main.ts"], {
    NETWORK: "mainnet", OPERATOR_KEY: keyOf(operator), QUOTER_KEY: keyOf(signer), HEDGE_KEY: keyOf(hedger), RPC_URL: RPC, PUBLIC_RPC_URL: RPC,
    PORT, DESK_ADDRESS: desk, CHALLENGES_ADDRESS: bets, OLD_DESK_ADDRESS: "", NADO_GATEWAY: "", NADO_ARCHIVE: ARCHIVE, ALLOW_UNHEDGED: "1",
  });
  serverLog = log;
  await until("server", () => get("state"), 90);
  const first = await until("first prices", async () => { const s = await get("state"); return s.markets?.length === 23 && s.markets.every((m: any) => !m.stale) && s; }, 90);
  assert.ok(first.markets.every((m: any) => m.settledBy === "nado"));
  assert.equal(first.chainId, 57073);
  assert.equal(first.maxBudget, 50);
  const { MARKETS } = await import("../server/src/config.ts");
  await keepNadoGoing(MARKETS.filter((m) => !m.retired).map((m) => m.productId));
  const nobody = "0x0000000000000000000000000000000000000001";
  // With an empty reserve every market shows a price and none of them can be bought.
  const empty = await until("a quote in every market", async () => {
    const out = [];
    for (const m of first.markets) {
      const q = await get(`quote?market=${m.symbol}&side=up&days=7&budget=25&buyer=${nobody}`);
      if (q.error?.startsWith("Too many") || q.error?.startsWith("Prices are not")) return null;
      out.push([m.symbol, q] as const);
      await wait(0.6);
    }
    return out;
  }, 150);
  for (const [symbol, q] of empty) assert.ok(q.error ? /report results|closed around/.test(q.error) : q.signature === null && q.closed && q.breakEven > 0, `${symbol}: ${JSON.stringify(q).slice(0, 200)}`);
  step(`empty reserve: ${empty.filter(([, q]) => !q.error).length} of 23 markets show a price, and nothing is signed`);

  const marketAbi = parseAbi(["function markets(uint256) view returns (address feed, uint32 maxPriceAge, bool open)"]);
  const feedOf = async (id: number) => (await pub.readContract({ address: bets, abi: marketAbi, functionName: "markets", args: [BigInt(id)] }))[0];
  /** Lets the last seconds before `end` pass for real, and checks that a price was looked at right up to it. */
  const runOut = async (market: number, end: number) => {
    const feed = await feedOf(market);
    await skip(end - 14 - (await clock()));
    let last = 0;
    while ((await clock()) < end + 3) {
      const at = Number(await pub.readContract({ address: feed, abi: nadoFeedAbi, functionName: "checkedAt" }));
      if (at <= end) last = Math.max(last, at);
      await wait(0.4);
    }
    // Nado writes every three seconds here, and there is nothing to look at in between.
    assert.ok(last >= end - 5, `the last look at the price was ${end - last} seconds before the end`);
  };
  const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"] });
  const [a, b] = [await open(browser, ann.address), await open(browser, ben.address, { width: 390, height: 844 })];
  await a.goto(SITE);
  await a.locator(".preview .ask .cell").first().waitFor({ timeout: 30_000 });
  await shot(a, "0-launch");
  await a.goto(`${SITE}/#/trade/VVV`);
  await a.locator(".summary").waitFor({ timeout: 30_000 });
  assert.ok(await a.getByRole("button", { name: "Buying opens soon" }).isDisabled());
  await a.getByText("Buying opens once the reserve is funded").waitFor();
  await shot(a, "1-empty-simple");
  await connect(a);
  assert.ok(await a.getByRole("button", { name: "Buying opens soon" }).isDisabled());
  await a.getByRole("button", { name: "Pro", exact: true }).click();
  await a.locator(".chain td.call button").first().waitFor({ timeout: 30_000 });
  await a.getByText("Buying opens once the reserve is funded").waitFor({ timeout: 30_000 });
  await shot(a, "1-empty-pro");
  await a.goto(`${SITE}/#/how`);
  await a.getByText("Nado writes its prices on Ink").waitFor({ timeout: 30_000 });
  assert.equal(await a.getByText(/test network|fake money|Sepolia/i).count(), 0, "no test wording");
  await a.getByRole("button", { name: "Basic", exact: true }).click();
  step("both versions say why nothing can be bought yet");

  // A bet between two people needs no reserve.
  await a.goto(`${SITE}/#/challenges`);
  await a.getByRole("button", { name: "15 min" }).click();
  await a.getByRole("button", { name: /Bet \$20 it goes up/ }).click();
  await a.waitForURL(/#\/challenge\/0$/, { timeout: 30_000 });
  await b.goto(a.url());
  await b.getByRole("button", { name: "Connect wallet to join" }).click();
  await b.locator("dialog button.row").first().click();
  await b.getByRole("button", { name: /Bet \$20.00 it goes down/ }).click({ timeout: 30_000 });
  const joined = await until("both stakes in", async () => { const c = (await get("challenges"))[0]; return c.status === "starting" && c.acceptedAt; });
  const betFeed = await feedOf(0);
  // The server looks at the price at once, which has to happen before the margin of 30 seconds is over.
  const looked = await until("a look at the price", async () => { const at = Number(await pub.readContract({ address: betFeed, abi: nadoFeedAbi, functionName: "checkedAt" })); return at > joined && at; });
  assert.ok(looked < joined + 20, `looked ${looked - joined} seconds after joining`);
  // The end of the margin has to pass for real as well: the server copies every second around it.
  await skip(joined + 20 - (await clock()));
  while ((await clock()) < joined + 34) await wait(0.5);
  const live = await until("starting price", async () => { const c = (await get("challenges"))[0]; return c.status === "live" && c; });
  await shot(b, "2-duel-phone");
  const kept = [await balance(ann.address), await balance(ben.address)];
  await runOut(0, live.endsAt);
  const done = await until("result", async () => { const c = (await get("challenges"))[0]; return (c.status === "won" || c.status === "refunded") && c; });
  const gained = [cents((await balance(ann.address)) - kept[0]), cents((await balance(ben.address)) - kept[1])];
  assert.deepEqual(gained, done.status === "refunded" ? [20, 20] : done.endPrice > done.startPrice ? [40, 0] : [0, 40]);
  if (done.status === "refunded") assert.equal(done.endPrice ?? done.startPrice, done.startPrice, "only a draw is refunded");
  step(`a bet between two people ran from $${live.startPrice} to $${done.endPrice} (${done.status}) and paid out`);

  // Money goes in, and buying opens by itself.
  const boss = createWalletClient({ account: owner, transport: http(RPC) });
  await pub.waitForTransactionReceipt({ hash: await boss.writeContract({ address: USD, abi: usdAbi, functionName: "transfer", args: [desk, 1_000_000_000n], chain: null }) });
  await until("funded", async () => (await get("state")).funded);
  const buy = async (symbol: string, side: "Up" | "Down", id: number) => {
    await a.goto(`${SITE}/#/trade/${symbol}`);
    if (side === "Down") await a.locator(".sides label.down").click();
    await a.getByRole("button", { name: new RegExp(`Buy ${side === "Up" ? "call" : "put"} for \\$25`) }).click({ timeout: 45_000 });
    await a.waitForURL(new RegExp(`#/bet/${id}$`), { timeout: 45_000 }).catch(async () => {
      await shot(a, "failed");
      throw new Error(`buying ${symbol}: ${await a.locator(".note").first().textContent()}`);
    });
    return until("the option", async () => (await get(`option?id=${id}`)).option);
  };
  const vvv = await buy("VVV", "Up", 0);
  const ant = await buy("ANT", "Down", 1);
  const zec = await buy("ZEC", "Up", 2);
  await a.locator(".take").waitFor({ timeout: 30_000 });
  const had = await balance(ann.address);
  await a.locator(".take").click();
  await a.getByText("Cashed out early").waitFor({ timeout: 30_000 });
  const back = cents((await balance(ann.address)) - had);
  assert.ok(back > 19 && back < 22.5, `closing at once should pay about $21, paid ${back}`);
  await shot(a, "3-cashed-out");
  step(`funded with $1,000, bought VVV, Anthropic and ${zec.market}, closed one early for $${back}`);

  // An order waits for its price, buys by itself, and the option closes by itself. Nobody touches the page.
  const solNow = async () => (await get("state")).markets.find((m: any) => m.symbol === "SOL").spot;
  const move = async (to: number) => { solMoved = to; await wait(4); };
  const myOrder = async () => (await get(`orders?buyer=${ann.address}`))[0];
  const placeOrder = async (better: string) => {
    await a.goto(`${SITE}/#/trade/SOL`);
    await a.getByRole("button", { name: "At my price" }).click();
    await a.getByRole("button", { name: better, exact: true }).click();
    await a.getByRole("button", { name: /Set order for \$25/ }).click({ timeout: 45_000 });
    await a.getByText("It buys by itself when SOL").waitFor({ timeout: 30_000 }).catch(async () => {
      await shot(a, "failed");
      throw new Error(`order: ${await a.locator(".ticket .note").first().textContent()}`);
    });
    await a.locator(".orders").getByRole("button", { name: "Cancel" }).waitFor({ timeout: 30_000 });
  };
  let purse = await balance(ann.address);
  await placeOrder("−5%");
  assert.equal(cents(purse - (await balance(ann.address))), 25);
  await shot(a, "4-order");
  await a.locator(".orders").getByRole("button", { name: "Cancel" }).click();
  await until("the money back", async () => cents(await balance(ann.address)) === cents(purse));
  await a.getByText("Your money is back in your wallet").waitFor({ timeout: 30_000 });
  assert.equal(await a.locator(".orders tbody tr").count(), 0, "a cancelled order is gone at once");
  step("an order was cancelled and all of its money came back");

  await placeOrder("−1%");
  const wanted = await until("the second order", async () => { const o = await myOrder(); return o.id === 1 && o; });
  await wait(8);
  assert.equal((await myOrder()).status, "waiting", "not before the price is there");
  await move(0.985);
  const filled = await until("the order to be filled", async () => { const o = await myOrder(); return o.status === "filled" && o; });
  const got1 = await until("its option", async () => (await get(`option?id=${filled.option}`)).option);
  assert.ok(got1.strike <= wanted.trigger && got1.breakEven <= wanted.worstBreakEven, JSON.stringify({ got1, wanted }));
  assert.deepEqual([got1.market, got1.up, got1.cost, got1.buyer], ["SOL", true, 25, ann.address]);
  assert.equal(cents(purse - (await balance(ann.address))), 25);
  step(`an order for $${wanted.trigger} was bought by itself at a strike of $${got1.strike}`);

  const setExit = async (id: string, take: string, stop: string) => {
    await a.goto(`${SITE}/#/bet/${id}`);
    await a.getByRole("button", { name: "Set it" }).click({ timeout: 30_000 });
    if (take) await a.getByLabel("Take profit at").fill(take);
    if (stop) await a.getByLabel("Stop loss at").fill(stop);
    await shot(a, `5-exit-form-${id}`);
    await a.getByRole("button", { name: "Save", exact: true }).click();
    await a.getByText("Saved. You can close this page.").waitFor({ timeout: 30_000 });
    await until("the exit", async () => (await get(`option?id=${id}`)).option.exit);
  };
  const whenClosed = (id: string) => until("closing by itself", async () => { const { option } = await get(`option?id=${id}`); return option.closed && option; }, 90);
  await setExit(filled.option, "24", "4");
  await shot(a, "5-exit");
  purse = await balance(ann.address);
  await wait(6);
  assert.equal((await get(`option?id=${filled.option}`)).option.closed, false, "not before it pays enough");
  await move(1.02);
  const taken = await whenClosed(filled.option);
  assert.ok(taken.cashedOut && taken.payout >= 24, `paid ${taken.payout}`);
  assert.equal(cents((await balance(ann.address)) - purse), cents(taken.payout));
  step(`it took its profit by itself: $${taken.payout} for a $25 option, straight to the buyer`);

  const falling = await buy("SOL", "Up", Number(filled.option) + 1);
  await setExit(falling.id, "", "15");
  purse = await balance(ann.address);
  let over = false;
  const closing = whenClosed(falling.id).finally(() => { over = true; });
  for (let to = 1.016; !over && to > 0.95; to -= 0.004) await move(to);
  const cut = await closing;
  assert.ok(cut.cashedOut && cut.payout <= 15 && cut.payout >= 7.5, `paid ${cut.payout}`);
  assert.equal(cents((await balance(ann.address)) - purse), cents(cut.payout));
  step(`and a stop loss at $15 closed another for $${cut.payout}, with SOL at $${await solNow()}`);
  await move(1);

  // Someone's agent trades with the tool that the site hands out, from its own wallet.
  const toolFile = join(tmpdir(), `duets-agent-${process.pid}.mjs`);
  writeFileSync(toolFile, await (await fetch(`${SITE}/duets-agent.mjs`)).text());
  const toolEnv = { ...process.env, DUETS_HOME: mkdtempSync(join(tmpdir(), "duets-agent-")), DUETS_TEST: JSON.stringify({ site: `http://127.0.0.1:${PORT}`, rpc: RPC, desk }) };
  const tool = async (...args: string[]) => (await promisify(execFile)("node", [toolFile, ...args], { encoding: "utf8", env: toolEnv })).stdout;
  const call = async (name: string, input: object = {}) => JSON.parse(await tool("call", name, JSON.stringify(input)));
  /** The same with a person at the keyboard who answers. */
  const atKeyboard = (answer: string, ...args: string[]) => new Promise<string>((done) => {
    const p = spawn("script", ["-qec", ["node", toolFile, ...args].join(" "), "/dev/null"], { env: toolEnv, stdio: ["pipe", "pipe", "inherit"] });
    let said = "";
    p.stdout.on("data", (d) => { if (!said.includes("to go on") && String(d).includes("to go on")) p.stdin.write(`${answer}\n`); said += d; });
    p.on("close", () => done(said));
  });
  const agent = (await tool("setup")).match(/0x\w{40}/)![0] as Address;
  const wish = { market: "BTC", direction: "up", days: 3, spend: 5 };
  assert.equal((await call("buy", wish)).practice, true);
  assert.equal((await get(`options?buyer=${agent}`)).length, 0, "practice never reaches the network");
  await assert.rejects(tool("real"), /Only a person at the keyboard/);
  assert.match(await atKeyboard("no", "real"), /Nothing was changed/);
  assert.match(await atKeyboard("real", "real"), /Real money is on/);
  await assert.rejects(tool("call", "buy", JSON.stringify(wish)), /not enough/);
  await store(USD, slotOf("address", agent, dollars), 30_000_000n);
  await rpc("anvil_setBalance", [agent, toHex(10n ** 17n)]);
  await assert.rejects(tool("call", "buy", JSON.stringify({ ...wish, spend: 10 })), /limit is \$5 for one bet/);
  const agreed = (await call("price", wish)).breakEven;
  await assert.rejects(tool("call", "buy", JSON.stringify({ ...wish, agreedBreakEven: agreed * 0.98 })), /price moved/);
  const bet = await call("buy", { ...wish, agreedBreakEven: agreed });
  assert.equal(await balance(agent), 25);
  await until("the agent's bet", async () => (await call("my_bets")).bets.find((b: any) => b.id === bet.id && b.status === "open"));
  await assert.rejects(tool("call", "close_bet", JSON.stringify({ id: "0" })), /does not belong/);
  await assert.rejects(tool("call", "close_bet", JSON.stringify({ id: bet.id, atLeast: 5 })), /less than/);
  const got = (await call("close_bet", { id: bet.id, atLeast: 3 })).paidOut;
  assert.equal(cents(await balance(agent)), cents(25 + got));
  // Two at once can never both slip under the limit: $5 is spent, $15 is left.
  const many = await Promise.allSettled([1, 2, 3, 4, 5].map(() => tool("call", "buy", JSON.stringify(wish))));
  assert.ok(many.some((r) => r.status === "fulfilled"));
  assert.ok((await call("wallet")).spentInLast24Hours <= 20);
  for (const b of (await until("their bets", async () => { const { bets } = await call("my_bets"); return bets.length === 1 + many.filter((r) => r.status === "fulfilled").length && bets; })).filter((b: any) => b.status === "open")) await call("close_bet", { id: b.id });
  const mine = person(8).address;
  assert.match(await atKeyboard("yes", "withdraw", mine), /Sent \$/);
  assert.equal(await balance(agent), 0);
  assert.ok((await balance(mine)) > 20);
  step(`an agent practised, bought with its own wallet, closed for $${got}, kept to its limits and gave the rest back`);

  // The owner takes out everything that is free. What is set aside for the two open options has to stay.
  const home = mkdtempSync(join(tmpdir(), "ink-owner-"));
  mkdirSync(join(home, ".ink-duets-owner"));
  writeFileSync(join(home, ".ink-duets-owner/key"), keyOf(owner), { mode: 0o600 });
  const away = person(9).address;
  const takeOut = async (...args: string[]) => (await promisify(execFile)("node", ["server/src/take-out.ts", ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, HOME: home, NETWORK: "mainnet", OPERATOR_KEY: keyOf(operator), QUOTER_KEY: keyOf(signer), HEDGE_KEY: keyOf(hedger), RPC_URL: RPC, DESK_ADDRESS: desk, CHALLENGES_ADDRESS: bets },
  })).stdout;
  const inDesk = await balance(desk);
  assert.match(await takeOut(), /\$250\.00 is set aside/);
  await takeOut("reserve", "all", away);
  assert.equal(await balance(desk), inDesk, "nothing moves without --send");
  await assert.rejects(takeOut("reserve", String(inDesk), away, "--send"), /can be taken out right now/);
  await assert.rejects(takeOut("reserve", "all", desk, "--send"), /would be lost/);
  await takeOut("reserve", "all", away, "--send");
  assert.equal(await balance(desk), 250);
  assert.equal(cents(await balance(away)), cents(inDesk - 250));
  step(`the owner took out $${cents(inDesk - 250)}, and the $250 for open options stayed`);

  // Each is decided by Nado's price just before its end.
  // Whichever ends first goes first: that depends on the time of day.
  for (const [o, id] of ([[vvv, 0], [ant, 1]] as const).toSorted((x, y) => x[0].expiry - y[0].expiry)) {
    const before = await balance(ann.address);
    await runOut(first.markets.find((m: any) => m.symbol === o.market).id, o.expiry);
    const end = await until(`${o.market} result`, async () => { const { option } = await get(`option?id=${id}`); return option.closed && option; });
    assert.notEqual(end.settlementPrice, null);
    const { price } = [...(await nado.indexPrices("https://archive.prod.nado.xyz/v1", [MARKETS.find((m) => m.symbol === o.market)!.productId])).values()][0];
    assert.ok(Math.abs(end.settlementPrice / price - 1) < 0.01, `${end.settlementPrice} against ${price}`);
    assert.equal(cents((await balance(ann.address)) - before), cents(end.payout));
    step(`${o.market} settled at $${end.settlementPrice}, bought at $${o.strike}, paid $${end.payout}`);
  }

  // When Nado stops writing, its old price is never copied as a new one.
  nadoRuns = false;
  await wait(4);
  const feed = await feedOf(0);
  const last = async () => (await pub.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" }))[0];
  await pub.waitForTransactionReceipt({ hash: await boss.writeContract({ address: feed, abi: nadoFeedAbi, functionName: "record", chain: null }) }).catch(() => {});
  const stopped = await last();
  // Every other market may still make one copy of what Nado wrote before it stopped, and then none.
  await skip(4000);
  await wait(10);
  const fees = await pub.getBalance({ address: operator.address });
  await skip(4000);
  await wait(8);
  assert.equal(await last(), stopped);
  assert.equal(await pub.getBalance({ address: operator.address }), fees, "no fees spent on copies that would fail");
  nadoRuns = true;
  await until("copies resume", async () => (await last()) > stopped);
  step("with Nado stopped no price was copied and no fee was spent, and it went on by itself afterwards");

  await takeOut("reserve", "all", away, "--send");
  assert.equal(await balance(desk), 0);
  step("with every option finished the owner took out the rest, to the last cent");

  assert.deepEqual(errors, []);
  const bad = log().split("\n").filter((l) => l && !/listening|challenge \d+: |settled option|no new price|order \d+: filled|closed by itself/.test(l));
  if (bad.length) console.log(`server also said:\n${[...new Set(bad)].join("\n")}`);
  await browser.close();
  console.log(`all good, pictures in ${SHOTS}`);
} catch (e) {
  console.error(serverLog());
  throw e;
} finally {
  for (const p of running) p.kill();
  archive.close();
}
process.exit(0);
