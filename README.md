# Duets

Simple up-or-down options on crypto, stocks and gold (23 markets on sale), on Ink. The contracts that hold the money were checked three times by IMD's audit service, which is no promise that nothing is wrong with them. `NadoFeed.sol` is newer: two more checks found four medium problems in how it is used, which are fixed, and the attacks they came with are now tests.

- `contracts/` sells options, buys them back early, holds the reserve and pays out (`OptionsDesk`), and holds the stakes of bets between two people (`Challenges`). `NadoFeed` copies one market's price from Nado's contract on Ink. Every option's full payout is set aside when it is sold.
- Orders and exits: a limit order leaves its dollars in `OptionsDesk` until the market reaches the chosen price, and a buyer can set at which amounts an option closes by itself. The server does both, and the contract holds it to the buyer's terms. A price that fills an order is signed for that order only, so nobody else can make it buy early.
- `server/` signs prices, hedges what was sold on Nado, and settles options and bets when they end.
- `web/` is the site.
- `engine/` holds the pricing maths and the replay over past Nado prices.
- `agent/` is the tool that lets someone's own agent trade from its own small wallet, with MCP or commands. It is built into one file, `web/dist/duets-agent.mjs`, and served by the site. Agents start at `web/public/skill.md`.
- `e2e/` plays the whole app in real browsers on a private copy of the network.

## Run it

```sh
pnpm install
pnpm wallet          # makes a test wallet in .env and prints its address
# send that address some Ink Sepolia ETH from a faucet
pnpm run deploy      # prints DESK_ADDRESS and CHALLENGES_ADDRESS, add both to .env
pnpm fund-hedge      # deposits test dollars on Nado's test exchange
pnpm build && pnpm start
```

Then open http://localhost:8787.

## Run it on Ink mainnet

```sh
pnpm wallet:mainnet                  # makes four keys: the owner's in ~/.ink-duets-owner, the server's in .env.mainnet
# send the owner's address a little ETH on Ink
pnpm deploy:mainnet                  # tries it out, sends nothing
pnpm deploy:mainnet --broadcast      # real: add the two addresses it prints to .env.mainnet
pnpm build && pnpm start:mainnet
```

It opens with an empty reserve: every price is shown, people can bet against each other, and nothing is sold. Buying opens by itself once the options contract holds USDT0 and the hedge account on Nado is funded (`pnpm fund-hedge:mainnet 200` moves dollars from the hedge wallet to Nado). Nado takes no order under $100, so very small sales stay unhedged. `pnpm take-out:mainnet` shows how much can be taken back out of the reserve and Nado, and does it when told `--send`. The `Dockerfile` runs the server. Give it the lines of `.env.mainnet`, never the owner's key, and never run two servers with the same keys.

To replace the contracts while options are still open, move the old address to `OLD_DESK_ADDRESS` in `.env` before deploying. The server then hedges and pays out both until you remove it. It can look after one replaced contract at a time: its options, but not its orders. On mainnet `pnpm replace-desk:mainnet` puts a new options contract in the place of an empty one, with the same markets, feeds and limits; add `--broadcast` to really do it. Stop sales on the old one first. The new one starts with sales stopped too. Put the old address in `OLD_DESK_ADDRESS` to keep showing its history.

## Check it

```sh
pnpm test && pnpm typecheck && pnpm test:contracts
pnpm build && CHROME=/path/to/chromium pnpm rehearse   # and rehearse:mainnet, on a copy of the real network
pnpm run fetch && pnpm backtest BTC
```

## How prices decide who wins

- The final price is the last one the feed published at or before the end. Every bet remembers the feed's phase when it began, so a change of feed contract never gives anyone a choice between two prices (`contracts/src/PriceRounds.sol`).
- A bet between two people starts at the first price published at least 30 seconds after the second person joins, and runs its full length from there. With no price within 75 minutes, both get their money back.
- A refund always needs proof that no usable price exists. When a bet ran to its end, it is possible from one day after that. From 30 days after the end, a round the feed refuses to show counts as never published.
- Options on stocks and gold end only between 15:00 and 20:00 UTC, Monday to Friday. Single stocks are not sold across the weeks in which companies report results. `server/src/calendar.ts` holds the holidays and has to be extended before 2028.

- On mainnet the prices are Nado's own oracle prices, which it writes to its contract on Ink. They carry no time, so `NadoFeed.record()` copies each new one into a round stamped with the block time. Anyone may call it. The server does so while options are for sale, right after someone joins a bet, and every second just before anything ends.
- A bet between two people on those prices starts at the first price that Nado is known to have written at least 30 seconds after the second person joined. In a quiet market that can take a while. `Challenges` must not be given a Chainlink feed: those report the time a price was observed, some seconds before it was published, and a bet whose first price was observed too early never starts and is refunded.

## Known limits of the contracts

- `NadoFeed` trusts Nado: its contract can be upgraded, and if it kept writing but left one price unchanged, nobody could tell. When Nado stops completely, one more round per market can still carry its last price.
- With `NadoFeed` the last round before an end is made by whoever calls `record()` last, and they have seen the price. The server answers by calling every second up to the end, so it must be running then. If nobody calls, options and bets are settled at a price up to 30 minutes old. Older than that, the money goes back, and a buyer who is ahead can still record in time to be paid.
- Only list Chainlink's standard proxies for its OCR feeds, never SVR proxies. Feeds that refuse single rounds in the middle of a phase, or use up all their gas when they refuse, could leave a bet that nobody closed for 30 days with two outcomes or with none.
- The same is true if nine feed contracts in a row were replaced and eight of them never answered.
- An offer to close an option early names the option by its number. If the network rewrote its last blocks and two purchases swapped places, it could pay the wrong one. Offers last 30 seconds and count against `maxDailyBuyBackLoss`, so keep that limit small.
- An order for a put is held to its strike and breakeven, but a quoter that is wrong or stolen could fill one with a distant breakeven at a size too small to ever pay the most it asks for. The site always sets a close breakeven and a trigger. Whoever calls `placeOrder` directly has to set both: a put order that leaves them at zero accepts any fill.
- If the dollar token refuses a buyer's wallet, a take profit or stop loss cannot close their option. It then runs to its end, and the payout is kept for them.

## Before real money

- An outside audit and legal advice.
- Separate keys: `OPERATOR_KEY` pays network fees, `QUOTER_KEY` signs prices, `HEDGE_KEY` holds the Nado account, and the owner controls the contracts. On the test network the last two default to the operator. `DeployInk.s.sol` makes the deploying wallet the owner: hand both contracts to a multisig (`transferOwnership`, then `acceptOwnership`) before the reserve holds more than you would leave to a single key.
- Leave `ALLOW_UNHEDGED` unset, so sales stop when hedging fails.
- Set `TEAM_KEY` to a long random password. The Reserve page at `#/reserve` is not in the menu and opens only with it.
- Run the server behind a proxy, with `TRUST_PROXY=1` so that visitors are limited one by one.
- `RPC_URL` is private to the server. Browsers get `PUBLIC_RPC_URL`.
- Pass Chainlink's sequencer uptime feed to both contracts, and set each market's sale age just above how often its feed updates.
- Real price feeds for every market. On the test network only BTC and ETH use Chainlink; the server writes the rest itself, and the prices for every bet between people, which is only acceptable for testing.
- Moving money between the contract and the hedge account is manual.
