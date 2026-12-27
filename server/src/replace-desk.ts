import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

// Puts a new options contract on Ink mainnet in the place of an empty one. Only tries it out unless told "--broadcast".
const real = process.argv.includes("--broadcast");
if (process.env.NETWORK !== "mainnet" || !process.env.DESK_ADDRESS) throw new Error("run this with .env.mainnet");
const { status } = spawnSync("forge", ["script", "script/ReplaceDesk.s.sol", "--rpc-url", process.env.RPC_URL || "ink", "--slow", ...(real ? ["--broadcast"] : [])], {
  cwd: new URL("../../contracts", import.meta.url), stdio: "inherit",
  env: { PATH: process.env.PATH, HOME: process.env.HOME, DESK_ADDRESS: process.env.DESK_ADDRESS, OWNER_KEY: readFileSync(`${homedir()}/.ink-duets-owner/key`, "utf8").trim() },
});
process.exit(status ?? 1);
