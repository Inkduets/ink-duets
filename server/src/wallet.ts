import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { REAL } from "./config.ts";

// Makes fresh keys and stores them where only you can read them. Never replaces a key that is already there.
const file = new URL(REAL ? "../../.env.mainnet" : "../../.env", import.meta.url);
const current = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
const add = (line: string) => writeFileSync(file, `${current()}${line}\n`, { mode: 0o600 });
function keep(name: string): string {
  const known = () => current().match(new RegExp(`^${name}=(0x[0-9a-fA-F]{64})$`, "m"))?.[1] as `0x${string}` | undefined;
  if (!known()) add(`${name}=${generatePrivateKey()}`);
  return privateKeyToAddress(known()!);
}

if (REAL) {
  if (!/^NETWORK=/m.test(current())) add("NETWORK=mainnet");
  // The owner can take out the reserve, so its key is kept away from everything that goes on the server.
  const folder = `${homedir()}/.ink-duets-owner`;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!existsSync(`${folder}/key`)) writeFileSync(`${folder}/key`, generatePrivateKey(), { mode: 0o600 });
  console.log(`Owner (send the network fees here): ${privateKeyToAddress(readFileSync(`${folder}/key`, "utf8").trim() as `0x${string}`)}`);
  console.log(`Pays network fees: ${keep("OPERATOR_KEY")}\nSigns prices: ${keep("QUOTER_KEY")}\nHolds the Nado account: ${keep("HEDGE_KEY")}`);
} else {
  const address = keep("OPERATOR_KEY");
  keep("QUOTER_KEY");
  console.log(`Test wallet: ${address}`);
}
