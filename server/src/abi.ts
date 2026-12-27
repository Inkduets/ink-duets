import { parseAbi } from "viem";

/** Stocks end up to four hours before the full number of days is over, so an order allows for that. */
export const ORDER_EARLY = 5 * 3600;

export const deskAbi = parseAbi([
  "struct Quote { address buyer; uint256 marketId; bool isCall; uint256 strike; uint256 size; uint256 expiry; uint256 premium; uint256 maxPayout; uint256 deadline; uint256 nonce; uint256 forOrder; }",
  "struct Option { address buyer; uint16 marketId; uint40 expiry; bool isCall; bool closed; uint16 phase; uint256 strike; uint256 size; uint256 premium; uint256 maxPayout; }",
  "struct BuyBack { uint256 id; uint256 amount; uint256 deadline; bool forExit; }",
  "function buy(Quote q, bytes signature) returns (uint256)",
  "function cashOut(BuyBack b, bytes signature)",
  "function cashedOut(uint256 id) view returns (uint256)",
  "struct Exit { uint80 takeAt; uint80 stopAt; uint80 stopFloor; }",
  "struct OrderTerms { uint16 marketId; bool isCall; uint40 goodUntil; uint32 minDuration; uint96 premium; uint96 maxPayout; uint96 worstBreakEven; uint96 trigger; }",
  "struct Order { address buyer; bool closed; uint64 filledAs; OrderTerms terms; }",
  "function setExit(uint256 id, Exit e)",
  "function exits(uint256 id) view returns (uint80 takeAt, uint80 stopAt, uint80 stopFloor)",
  "function placeOrder(OrderTerms t) returns (uint256)",
  "function fillOrder(uint256 orderId, Quote q, bytes signature) returns (uint256)",
  "function cancelOrder(uint256 orderId)",
  "function getOrder(uint256 orderId) view returns (Order)",
  "function orderCount() view returns (uint256)",
  "function settle(uint256 id, uint80[] rounds) returns (uint256)",
  "function refund(uint256 id, uint80[] rounds)",
  "function getOption(uint256 id) view returns (Option)",
  "function optionCount() view returns (uint256)",
  "function settlementPrice(uint256 id) view returns (uint256)",
  "function payoutAt(uint256 id, uint256 price) view returns (uint256)",
  "function freeReserve() view returns (uint256)",
  "function locked() view returns (uint256)",
  "function marketCount() view returns (uint256)",
  "function quoter() view returns (address)",
  "function limits() view returns (uint32 minDuration, uint32 maxDuration, uint16 strikeToleranceBps, uint16 maxPayoutMultiple, uint256 maxPayoutPerOption, uint256 maxLockedPerMarket, uint256 maxDailyRisk, uint256 maxDailyBuyBackLoss)",
  "function dailyUse() view returns (uint256 risk, uint256 buyBackLoss)",
  "function owed(address who) view returns (uint256)",
  "function claim(address who)",
  "function paused() view returns (bool)",
  "function usd() view returns (address)",
  "function markets(uint256) view returns (address feed, uint32 maxPriceAge, uint32 maxSaleAge, bool marketHours, bool open)",
  "event Bought(uint256 indexed id, address indexed buyer, uint256 indexed marketId, uint256 premium)",
  "event OrderPlaced(uint256 indexed orderId, address indexed buyer, uint256 indexed marketId, uint256 premium)",
  "error BuyingPaused()", "error MarketClosed()", "error NotBuyer()", "error QuoteExpired()", "error QuoteAlreadyUsed()",
  "error BadSignature()", "error BadTerms()", "error OverLimit()", "error ReserveTooLow()", "error StalePrice()", "error FeedChanged()",
  "error NotExpired()", "error WrongRound()", "error SequencerDown()",
  "error AlreadyClosed()", "error RefundNotReady()", "error AlreadyExpired()",
]);

/** The contract this one replaced, for options that are still open on it. */
export const oldDeskAbi = parseAbi([
  "struct Option { address buyer; uint32 marketId; uint40 expiry; bool isCall; bool closed; uint256 strike; uint256 size; uint256 premium; uint256 maxPayout; }",
  "function recordPrice(uint256 marketId, uint256 expiry, uint80 roundId)",
  "function settle(uint256 id) returns (uint256)",
  "function refund(uint256 id)",
  "function getOption(uint256 id) view returns (Option)",
  "function optionCount() view returns (uint256)",
  "function settlementPrice(uint256 marketId, uint256 expiry) view returns (uint256)",
  "function payoutAt(uint256 id, uint256 price) view returns (uint256)",
  "function marketCount() view returns (uint256)",
  "function markets(uint256) view returns (address feed, uint32 maxPriceAge, bool open)",
  "error NotExpired()", "error WrongRound()", "error StalePrice()", "error PriceNotRecorded()", "error PriceAlreadyRecorded()",
  "error AlreadyClosed()", "error RefundNotReady()",
]);

export const challengesAbi = parseAbi([
  "struct Challenge { address maker; uint32 marketId; uint32 duration; bool makerUp; uint8 status; uint16 feeBps; address taker; uint40 joinBy; uint40 acceptedAt; uint16 phase; address opponent; uint96 stake; uint128 startPrice; uint128 endPrice; address winner; uint40 startedAt; }",
  "function create(uint32 marketId, bool up, uint96 stake, uint32 duration, uint32 joinWindow, address opponent) returns (uint256)",
  "function accept(uint256 id)",
  "function cancel(uint256 id)",
  "function start(uint256 id, uint80 roundId)",
  "function finish(uint256 id, uint80[] rounds)",
  "function refund(uint256 id, uint80[] rounds)",
  "function owed(address who) view returns (uint256)",
  "function claim(address who)",
  "function getChallenge(uint256 id) view returns (Challenge)",
  "function challengeCount() view returns (uint256)",
  "function marketCount() view returns (uint256)",
  "function markets(uint256) view returns (address feed, uint32 maxPriceAge, bool open)",
  "function minStake() view returns (uint96)",
  "function maxStake() view returns (uint96)",
  "function feeBps() view returns (uint16)",
  "function paused() view returns (bool)",
  "event Created(uint256 indexed id, address indexed maker, uint256 indexed marketId, uint256 stake)",
  "error NewBetsPaused()", "error MarketClosed()", "error BadTerms()", "error WrongStatus()", "error JoinClosed()", "error NotInvited()",
  "error NotMaker()", "error NotExpired()", "error WrongRound()", "error StalePrice()", "error RefundNotReady()", "error SequencerDown()",
]);

/**
 * Public RPC endpoints sit in front of several nodes that can lag each other by a few blocks, so a
 * read right after a confirmed transaction may not see it. Retries until `fn` works or time runs out.
 */
export async function settled<T>(fn: () => Promise<T>, tries = 6, waitMs = 1000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export const hubAbi = parseAbi([
  "function publish(address[] feeds, int192[] answers)",
  "function owner() view returns (address)",
]);

/** The feed that copies Nado's price, see NadoFeed.sol. */
export const nadoFeedAbi = parseAbi(["function nado() view returns (address)", "function productId() view returns (uint32)", "function record() returns (uint80)", "function checkedAt() view returns (uint64)"]);

export const multicallAbi = parseAbi([
  "struct Call { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call[] calls) payable returns (Result[])",
]);

export const feedAbi = parseAbi([
  "function hub() view returns (address)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function getRoundData(uint80) view returns (uint80, int256, uint256, uint256, uint80)",
]);

export const quoteTypes = {
  Quote: [
    { name: "buyer", type: "address" },
    { name: "marketId", type: "uint256" },
    { name: "isCall", type: "bool" },
    { name: "strike", type: "uint256" },
    { name: "size", type: "uint256" },
    { name: "expiry", type: "uint256" },
    { name: "premium", type: "uint256" },
    { name: "maxPayout", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "forOrder", type: "uint256" },
  ],
} as const;

export const buyBackTypes = {
  BuyBack: [
    { name: "id", type: "uint256" },
    { name: "amount", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "forExit", type: "bool" },
  ],
} as const;
