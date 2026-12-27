import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { isHex, type Hex } from "viem";

/** An error whose message is written for the person or the agent using the tool. */
export class Plain extends Error {}

export interface Settings { mode: "practice" | "real"; perBet: number; perDay: number }
export interface PracticeBet {
  id: string; market: string; up: boolean; strike: number; units: number; cost: number; max: number; expiry: number; openedAt: number;
  /** Set once it is over. */
  payout: number | null; closedEarly: boolean;
}
interface Spent { at: number; usd: number; mode: Settings["mode"] }

const DEFAULTS: Settings = { mode: "practice", perBet: 5, perDay: 20 };
const DAY = 86_400_000;
/** A lock older than this was left behind by something that crashed. */
const LOCK_MS = 5 * 60_000;

export const folder = () => process.env.DUETS_HOME || join(homedir(), ".duets-agent");
const at = (name: string) => join(folder(), name);

function read<T>(name: string, fallback: T): T {
  if (!existsSync(at(name))) return fallback;
  try {
    return JSON.parse(readFileSync(at(name), "utf8"));
  } catch {
    throw new Plain(`${at(name)} cannot be read. Nothing is bought until it is fixed or removed.`);
  }
}

/** Written next to the old file and swapped in, so that a crash never leaves half a file. */
function write(name: string, text: string) {
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  writeFileSync(`${at(name)}.new`, text, { mode: 0o600 });
  renameSync(`${at(name)}.new`, at(name));
}

export function settings(): Settings {
  const s = { ...DEFAULTS, ...read<Partial<Settings>>("settings.json", {}) };
  if ((s.mode !== "practice" && s.mode !== "real") || !(s.perBet > 0) || !(s.perDay > 0)) {
    throw new Plain(`The settings in ${at("settings.json")} make no sense. Nothing is bought until they are fixed.`);
  }
  return s;
}
export const saveSettings = (s: Settings) => write("settings.json", JSON.stringify(s, null, 2));

export const hasKey = () => existsSync(at("key"));
export function account() {
  if (!hasKey()) throw new Plain("There is no wallet yet. The person you work for has to run the `setup` command first.");
  const key = readFileSync(at("key"), "utf8").trim();
  if (!isHex(key) || key.length !== 66) throw new Plain(`${at("key")} does not hold a key.`);
  return privateKeyToAccount(key as Hex);
}
/** Makes the wallet, unless there is one. Never replaces a key, because money may be on it. */
export function makeKey() {
  if (!hasKey()) {
    mkdirSync(folder(), { recursive: true, mode: 0o700 });
    writeFileSync(at("key"), generatePrivateKey(), { mode: 0o600, flag: "wx" });
    chmodSync(at("key"), 0o600);
  }
  return account().address;
}

const spending = (now: number) => read<Spent[]>("spending.json", []).filter((s) => now - s.at < DAY);
export const spentToday = (mode: Settings["mode"], now = Date.now()) => spending(now).filter((s) => s.mode === mode).reduce((a, s) => a + s.usd, 0);

/** Refuses what goes over a limit. */
export function checkLimits(usd: number, s = settings(), now = Date.now()) {
  const change = "Only the person you work for can change this, with the `limits` command.";
  if (usd > s.perBet) throw new Plain(`The limit is $${s.perBet} for one bet. ${change}`);
  const spent = spentToday(s.mode, now);
  if (spent + usd > s.perDay) throw new Plain(`The limit is $${s.perDay} in 24 hours, and $${spent} is already spent. ${change}`);
}

/** Counts money as spent. Done before it is sent, so that a crash can never make room for more. Returns how to undo it. */
export function count(usd: number, mode: Settings["mode"], now = Date.now()) {
  const entry: Spent = { at: now, usd, mode };
  write("spending.json", JSON.stringify([...spending(now), entry]));
  return () => {
    const all = spending(Date.now());
    const i = all.findIndex((s) => s.at === entry.at && s.usd === usd && s.mode === mode);
    if (i >= 0) write("spending.json", JSON.stringify(all.toSpliced(i, 1)));
  };
}

export const practiceBets = () => read<PracticeBet[]>("practice.json", []);
export const savePractice = (bets: PracticeBet[]) => write("practice.json", JSON.stringify(bets, null, 2));

/** One purchase at a time, also when several agents share this wallet. Otherwise each could pass the same limit. */
export async function alone<T>(job: () => Promise<T>): Promise<T> {
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const lock = at("busy");
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > LOCK_MS) rmdirSync(lock);
    mkdirSync(lock);
  } catch {
    throw new Plain("Something else is already being bought or closed with this wallet. Try again in a moment.");
  }
  try {
    return await job();
  } finally {
    rmdirSync(lock);
  }
}
