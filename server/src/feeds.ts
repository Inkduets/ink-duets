import type { Address } from "viem";
import type { Challenge } from "./challenges.ts";
import * as cfg from "./config.ts";

/** A bet between two people starts on the first price published this long after accepting. Set in the contract. */
export const START_MARGIN = 30;

export interface Feed {
  address: Address;
  /** "nado" copies Nado's own price on Ink, whoever asks it to. "test" is written by this server. */
  kind: "chainlink" | "test" | "nado";
  /** Set when it is a test feed this server writes to. */
  hub: Address | null;
  round: bigint;
  price: number;
  at: number;
}

/**
 * Whether a test feed needs a new price now. Each one costs network fees, so only when something depends on it.
 * `optionEnds` are options on the replaced contract, which wait for a price published after they end.
 */
export function feedDue(feed: Feed, spot: number, now: number, forOptions: boolean, optionEnds: number[], bets: Challenge[]): boolean {
  if (feed.round === 0n) return true;
  const gap = Math.abs(feed.price / spot - 1);
  const age = now - feed.at;
  if (forOptions && (gap > cfg.PUBLISH_GAP || age >= cfg.PUBLISH_SECONDS)) return true;
  if (optionEnds.some((end) => end < now && feed.at <= end)) return true;
  return starting(feed, now, bets) || bets.some((b) => {
    if (b.status !== "live" || b.endsAt! < now) return false;
    return gap > cfg.BET_PUBLISH_GAP || age >= cfg.BET_PUBLISH_SECONDS;
  });
}

const starting = (feed: Feed, now: number, bets: Challenge[]) =>
  bets.some((b) => b.status === "starting" && now > b.acceptedAt + START_MARGIN && feed.at <= b.acceptedAt + START_MARGIN);

/**
 * Whether Nado's price should be copied to the network now. `selling` keeps it fresh enough to sell on.
 * `ends` are the moments at which options and running bets in this market finish: the last copy before one decides it.
 */
export function recordDue(feed: Feed, spot: number, now: number, selling: boolean, ends: number[], bets: Challenge[]): boolean {
  if (selling && (Math.abs(feed.price / spot - 1) > cfg.RECORD_GAP || now - feed.at >= cfg.PUBLISH_SECONDS)) return true;
  if (ends.some((end) => now < end && now >= end - cfg.RECORD_BEFORE_END && feed.at < end - cfg.RECORD_BEFORE_END)) return true;
  return starting(feed, now, bets);
}
