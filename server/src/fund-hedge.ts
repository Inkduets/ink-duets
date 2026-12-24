import { createPublicClient, createWalletClient, defineChain, http, pad, parseAbi, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { settled } from "./abi.ts";
import { NETWORK, REAL } from "./config.ts";

// Deposits dollars from this wallet into its own account on Nado. On the test network it mints them first.
const ENDPOINT = REAL ? "0x05ec92D78ED421f3D3Ada77FFdE167106565974E" : "0x698D87105274292B5673367DEC81874Ce3633Ac2";
const USD = REAL ? "0x0200C29006150606B650577BBE7B6248F58470c1" : "0x60F50F902b2E91aef7D6c700Eb22599e297fa86F";
if (REAL && !process.argv[2]) throw new Error("say how many dollars, for example: pnpm fund-hedge:mainnet 200");
const amount = BigInt(Math.round(Number(process.argv[2] ?? 10_000) * 1e6));
const rpc = process.env.RPC_URL || NETWORK.rpc;
const abi = parseAbi([
  "function mint(address, uint256)",
  "function approve(address, uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function depositCollateral(bytes12 subaccountName, uint32 productId, uint128 amount)",
]);
const chain = defineChain({ id: NETWORK.id, name: NETWORK.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const account = privateKeyToAccount((process.env.HEDGE_KEY || (REAL ? "" : process.env.OPERATOR_KEY)) as `0x${string}`);
const pub = createPublicClient({ chain, transport: http(rpc) });
const wallet = createWalletClient({ chain, account, transport: http(rpc) });
if ((await pub.getChainId()) !== NETWORK.id) throw new Error(`RPC_URL is not ${NETWORK.name}`);

async function send(address: `0x${string}`, functionName: any, args: any) {
  const { request } = await settled(() => pub.simulateContract({ address, abi, functionName, args, account }));
  const receipt = await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request as any) });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
}
const read = (functionName: any, args: any) => pub.readContract({ address: USD, abi, functionName, args }) as Promise<bigint>;
if ((await read("balanceOf", [account.address])) < amount) {
  if (REAL) throw new Error(`${account.address} does not hold that many dollars`);
  await send(USD, "mint", [account.address, amount]);
}
if ((await read("allowance", [account.address, ENDPOINT])) < amount) await send(USD, "approve", [ENDPOINT, amount]);
await send(ENDPOINT, "depositCollateral", [pad(stringToHex("default"), { dir: "right", size: 12 }), 0, amount]);
console.log(`Deposited $${Number(amount) / 1e6} ${REAL ? "" : "of test money "}for ${account.address}`);
