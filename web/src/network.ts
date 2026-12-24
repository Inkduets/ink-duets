import type { State } from "./api.ts";

/** Everything that differs between the test network and the real one. */
export function network(state: Pick<State, "chainId">) {
  const real = state.chainId === 57073;
  return real
    ? { real, name: "Ink", label: "Ink mainnet", dollars: "USDT0", explorer: "https://explorer.inkonchain.com", getGas: "https://inkonchain.com/bridge", getMoney: "https://inkonchain.com/bridge" }
    : { real, name: "Ink Sepolia", label: "Test network, fake money", dollars: "Test dollars", explorer: "https://explorer-sepolia.inkonchain.com", getGas: "https://inkonchain.com/faucet", getMoney: null };
}

/** Where the prices that decide a result come from, in words. */
export function finalPrices(state: State): string {
  const by = (kind: State["markets"][number]["settledBy"]) => state.markets.filter((m) => m.settledBy === kind).map((m) => m.symbol);
  const [nado, linked, test] = [by("nado"), by("chainlink"), by("test")];
  return [
    nado.length && `Nado${nado.length < state.markets.length ? `, for ${nado.join(", ")}` : ""}. Nado writes its prices on Ink. A small contract copies them with the time, and the last copy before the end decides. Anyone can ask it for a new copy, and nobody, including us, can pick or change a price.`,
    linked.length && `Chainlink, for ${linked.join(", ")}.`,
    test.length && `On this test network, ${test.join(", ")} and all challenges use prices this app copies from Nado.`,
  ].filter(Boolean).join(" ");
}

export const checked = (state: State) =>
  `The contracts that hold the money were checked three times by IMD's audit service.${state.markets.some((m) => m.settledBy === "nado") ? " The small one that copies Nado's prices is newer and has not had that check yet." : ""} No check can promise that there are no mistakes left.`;
