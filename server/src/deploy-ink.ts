import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseEther } from "viem";
import { privateKeyToAddress } from "viem/accounts";

// Puts the contracts on Ink mainnet. Costs real network fees, so it only tries it out unless told "--broadcast".
const real = process.argv.includes("--broadcast");
const address = (name: string) => privateKeyToAddress(process.env[name] as `0x${string}`);
if (process.env.NETWORK !== "mainnet") throw new Error("run this with .env.mainnet");
if (process.env.DESK_ADDRESS) throw new Error("already deployed: DESK_ADDRESS is set in .env.mainnet");
const file = `${homedir()}/.ink-duets-owner/key`;
if (!existsSync(file)) throw new Error("make the wallets first: pnpm wallet:mainnet");
const { status } = spawnSync("forge", ["script", "script/DeployInk.s.sol", "--rpc-url", process.env.RPC_URL || "ink", "--slow", ...(real ? ["--broadcast"] : [])], {
  cwd: new URL("../../contracts", import.meta.url), stdio: "inherit",
  env: {
    PATH: process.env.PATH, HOME: process.env.HOME, OWNER_KEY: readFileSync(file, "utf8").trim(),
    OPERATOR_ADDRESS: address("OPERATOR_KEY"), QUOTER_ADDRESS: address("QUOTER_KEY"), OPERATOR_FEES_WEI: String(parseEther(process.env.OPERATOR_FEES ?? "0.003")),
  },
});
process.exit(status ?? 1);
