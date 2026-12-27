import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import * as duets from "./duets.ts";
import * as home from "./home.ts";

const wish = {
  market: z.string().describe("Symbol of the market, such as BTC, ETH, GOLD or NVDA"),
  direction: z.enum(["up", "down"]).describe("up buys a call, down buys a put"),
  days: z.number().int().describe("How many days it runs: 1, 2, 3, 4, 5 or 7"),
  spend: z.number().positive().describe("Dollars to spend. This is the most that can be lost"),
  strike: z.number().positive().optional().describe("The price it starts paying from. Leave it out for the one nearest to the price now"),
};

/** `writes` marks what can spend or move money. */
const TOOLS = {
  markets: { about: "Every market on Duets with its live price, and whether sales are open.", input: z.object({}), writes: false, run: () => duets.markets() },
  price: { about: "What one bet would cost and pay, with its breakeven. Buys nothing.", input: z.object(wish), writes: false, run: duets.price },
  buy: {
    about: "Buys one bet. In practice mode no money is used. In real mode it spends real money from this wallet and cannot be undone, only closed early for less.",
    input: z.object({ ...wish, agreedBreakEven: z.number().positive().optional().describe("The breakeven the person agreed to, from the price tool. The bet is refused if it has become clearly worse") }),
    writes: true, run: duets.buy,
  },
  my_bets: { about: "The bets of this wallet and the practice bets, with what each is worth now or has paid.", input: z.object({}), writes: false, run: () => duets.myBets() },
  close_bet: {
    about: "Closes one bet before its end, for what it is worth now less 3%.",
    input: z.object({ id: z.string().describe("The id from my_bets"), atLeast: z.number().nonnegative().optional().describe("Do not close for fewer dollars than this") }),
    writes: true, run: duets.closeBet,
  },
  wallet: { about: "The address and balance of this wallet, the mode (practice or real) and the spending limits.", input: z.object({}), writes: false, run: () => duets.wallet() },
} as const;

const INSTRUCTIONS = `Duets sells options that last 1 to 7 days on crypto, stocks and gold, on the Ink network. Up is a call, down is a put.
Rules: ask for a price before buying, and tell the person the most they can lose and the breakeven. Only buy what they asked for, or what fits instructions they gave you.
Picking the right direction is not enough: the price has to end past the breakeven. Never promise or suggest a profit.
The mode and the limits belong to the person. Never change them, never look for ways around them, and never ask for or show a private key.
Bets that run to the end pay out by themselves.`;

function server() {
  const s = new McpServer({ name: "duets", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  for (const [name, t] of Object.entries(TOOLS)) {
    s.registerTool(name, { description: t.about, inputSchema: t.input as z.ZodObject, annotations: { readOnlyHint: !t.writes, destructiveHint: t.writes, idempotentHint: !t.writes, openWorldHint: true } }, async (args: any) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await t.run(args as never), null, 1) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: duets.explain(e) }], isError: true };
      }
    });
  }
  return s;
}

const file = fileURLToPath(import.meta.url);
const HELP = `Duets for agents. It starts in practice mode, where no money is used.

For you:
  setup                     makes a wallet for your agent and shows how to connect it
  status                    shows the wallet, the mode and the limits
  limits <a bet> <a day>    the most it may spend, for example: limits 5 20
  real                      lets it use the real money in its wallet
  practice                  back to practice
  withdraw <your wallet>    sends all its dollars to you

For an agent that runs commands:
  call <tool> '<json>'      ${Object.keys(TOOLS).join(", ")}
  mcp                       the same tools for an app that speaks MCP`;

/** The person has to be there and say yes. */
async function agree(question: string, answer: string) {
  if (!process.stdin.isTTY) throw new home.Plain("Only a person at the keyboard can do this.");
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const said = await ask.question(`${question}\nType ${answer} to go on: `);
  ask.close();
  if (said.trim().toLowerCase() !== answer) throw new home.Plain("Nothing was changed.");
}

async function command([name, ...args]: string[]) {
  const show = (x: unknown) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
  const s = home.settings();
  switch (name) {
    case "setup": {
      const address = home.makeKey();
      home.saveSettings(s);
      const config = JSON.stringify({ mcpServers: { duets: { command: process.execPath, args: [file, "mcp"] } } }, null, 2);
      return show(`Your agent's own wallet, on the Ink network:\n  ${address}\n\nIts key is in ${home.folder()}. Keep that folder: whoever has the key has the money.\nIt is in ${s.mode} mode, with at most $${s.perBet} a bet and $${s.perDay} a day.\n\nAdd this to the MCP settings of your AI app, then restart the app:\n\n${config}\n\nThen ask it: "What can I bet on at Duets?"`);
    }
    case "status": return show(await duets.wallet());
    case "limits": {
      const [perBet, perDay] = args.map(Number);
      if (!(perBet >= 5 && perDay >= perBet)) throw new home.Plain("Say the most for one bet, at least 5, and the most for a day. For example: limits 5 20");
      await agree(`Your agent may then spend up to $${perBet} on a bet and $${perDay} in 24 hours.`, "yes");
      home.saveSettings({ ...s, perBet, perDay });
      return show("Saved.");
    }
    case "real": {
      const { address } = home.account();
      await agree(`Your agent will then bet real money from ${address}: up to $${s.perBet} a bet and $${s.perDay} in 24 hours.\nIt can lose all of it. Put in only what you can afford to lose.`, "real");
      home.saveSettings({ ...s, mode: "real" });
      return show(`Real money is on. The wallet needs USDT0 and a little ETH, both on Ink:\n  ${address}`);
    }
    case "practice": home.saveSettings({ ...s, mode: "practice" }); return show("Back to practice. No money is used.");
    case "withdraw": await agree(`This sends every dollar in the wallet to ${args[0]}.`, "yes"); return duets.withdraw(args[0] ?? "", show);
    case "call": {
      const tool = Object.hasOwn(TOOLS, args[0] ?? "") ? TOOLS[args[0] as keyof typeof TOOLS] : null;
      if (!tool) throw new home.Plain(`Pick one of ${Object.keys(TOOLS).join(", ")}`);
      let input: unknown;
      try { input = JSON.parse(args[1] ?? "{}"); } catch { throw new home.Plain("The second part has to be JSON."); }
      const checked = tool.input.safeParse(input);
      if (!checked.success) throw new home.Plain(z.prettifyError(checked.error));
      return show(await tool.run(checked.data as never));
    }
    default: show(HELP);
  }
}

const args = process.argv.slice(2);
if (args[0] === "mcp") serveStdio(server);
else await command(args).catch((e) => { console.error(duets.explain(e)); process.exitCode = 1; });
