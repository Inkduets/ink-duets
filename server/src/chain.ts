import { createPublicClient, createWalletClient, defineChain, http, type Abi, type Address } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { deskAbi, settled } from "./abi.ts";
import { loadConfig, NETWORK } from "./config.ts";

export const config = loadConfig();
export const account = privateKeyToAccount(config.key, { nonceManager });
/** Signs prices and nothing else. */
export const quoter = privateKeyToAccount(config.quoterKey);
/** Owns the account on Nado. */
export const hedger = privateKeyToAccount(config.hedgeKey);
/** The same address on every network. */
export const MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const chain = defineChain({
  id: NETWORK.id,
  name: NETWORK.name,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [config.rpcUrl] } },
  contracts: { multicall3: { address: MULTICALL } },
});
export const pub = createPublicClient({ chain, transport: http(config.rpcUrl), batch: { multicall: true }, pollingInterval: 1000 });
const wallet = createWalletClient({ chain, account, transport: http(config.rpcUrl) });
export const desk = { address: config.desk, abi: deskAbi } as const;

export const message = (e: unknown) => (e instanceof Error ? ((e as any).shortMessage ?? e.message) : String(e));

let queue: Promise<unknown> = Promise.resolve();

interface Request { address: Address; abi: Abi | readonly unknown[]; functionName: string; args: readonly unknown[]; /** Instead of an estimate. */ gas?: bigint }

/** Sends one transaction at a time, so that two loops never fight over a nonce. */
export function send(request: Request) {
  const run = queue.then(async () => {
    const { request: ready } = await settled(() => pub.simulateContract({ ...request, account } as any), 4);
    const receipt = await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(ready as any) });
    if (receipt.status !== "success") throw new Error(`${request.functionName} reverted`);
  });
  queue = run.catch(() => {});
  return run;
}

/** Sends at once, ahead of the queue, and does not wait to see it confirmed. For what is worthless a second later. */
export const push = (request: Request & { gas: bigint }) => wallet.writeContract({ ...request, chain, account } as any);

/** Runs `fn` forever, never overlapping itself, and keeps going after errors. Waits first unless `now`. */
export function loop(name: string, seconds: number, fn: () => Promise<void>, now = false) {
  const run = async () => {
    try {
      await fn();
    } catch (e) {
      console.error(`${name}: ${message(e)}`);
    }
    setTimeout(run, seconds * 1000);
  };
  setTimeout(run, now ? 0 : seconds * 1000);
}
