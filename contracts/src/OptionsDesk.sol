// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Payouts} from "./Payouts.sol";
import {IPriceFeed, PriceRounds} from "./PriceRounds.sol";

/// @title Sells cash-settled options with a capped payout, backed in full by its own reserve.
/// @notice Prices are signed off-chain by `quoter`. The contract holds every quote to the limits
/// below. Whoever holds a leaked quoter key can take at most `maxDailyRisk` at once, and as much again
/// for each day until the key is replaced or sales are paused, plus `maxDailyBuyBackLoss` in the same way
/// from options sold before, plus what buyers working with the thief once paid for options still open:
/// buying back at or below the premium is not counted. The thief can also close options that have a stop or a take
/// profit, for as little as their buyers allowed, and fill orders, on terms their buyers allowed. The owner must be a separate key from the quoter,
/// because the owner can raise the limits and withdraw the free reserve. The contract does not check this.
/// Prices use 8 decimals, option size 18 and dollars 6.
contract OptionsDesk is EIP712, Payouts {
    using SafeERC20 for IERC20;
    using PriceRounds for IPriceFeed;

    struct Market {
        IPriceFeed feed;
        /// Oldest feed price an option may be settled at, in seconds. Fixed when the market is added.
        uint32 maxPriceAge;
        /// Oldest feed price at which options may be sold. Keep it just above how often the feed updates.
        uint32 maxSaleAge;
        /// For stocks: options may only end on a weekday, in hours when New York trades. Holidays and early
        /// closes are not known here, so the quoter has to leave them out.
        bool marketHours;
        bool open;
    }

    struct Quote {
        address buyer;
        uint256 marketId;
        bool isCall;
        uint256 strike;
        uint256 size;
        uint256 expiry;
        uint256 premium;
        uint256 maxPayout;
        uint256 deadline;
        uint256 nonce;
        /// One more than the id of the order it may fill. Zero for a quote that its buyer uses with `buy`.
        uint256 forOrder;
    }

    /// An offer to close an option early for cash.
    struct BuyBack {
        uint256 id;
        uint256 amount;
        uint256 deadline;
        /// Whether others than the buyer may use it, when the amount is one the buyer chose with `setExit`.
        bool forExit;
    }

    struct Option {
        address buyer;
        uint16 marketId;
        uint40 expiry;
        bool isCall;
        bool closed;
        /// Feed phase when the option was sold. See PriceRounds.
        uint16 phase;
        uint256 strike;
        uint256 size;
        uint256 premium;
        uint256 maxPayout;
    }

    struct Limits {
        uint32 minDuration;
        uint32 maxDuration;
        /// How far in the money a strike may be, in basis points of the feed price.
        uint16 strikeToleranceBps;
        /// Largest payout allowed per dollar of premium.
        uint16 maxPayoutMultiple;
        uint256 maxPayoutPerOption;
        uint256 maxLockedPerMarket;
        /// Most that options may pay out above what they cost, sold at once. Room comes back evenly over a
        /// day, so up to twice this can be sold within the first 24 hours.
        uint256 maxDailyRisk;
        /// Most that early closes may pay out above what those options cost, by the same rule.
        uint256 maxDailyBuyBackLoss;
    }

    /// When an option may be closed without its buyer, in dollars paid out. All zero for never.
    struct Exit {
        /// Once it pays this or more.
        uint80 takeAt;
        /// Once it pays this or less,
        uint80 stopAt;
        /// but not for less than this. Limits what a leaked quoter key can do to the buyer.
        uint80 stopFloor;
    }

    /// What a buyer asks for when the price is not right yet. Only a quote signed for this very order can fill it.
    /// Whether the market has come to `trigger` is for the quoter to judge: here only the terms below are held to.
    struct OrderTerms {
        uint16 marketId;
        bool isCall;
        /// The order can be filled until then.
        uint40 goodUntil;
        /// The option has to run for at least this long after it is bought.
        uint32 minDuration;
        uint96 premium;
        uint96 maxPayout;
        /// The price at which the buyer gets the premium back: at most this for a call, at least this for a put.
        uint96 worstBreakEven;
        /// The market price the buyer waits for. The strike may not be above it for a call, or below it for a put.
        uint96 trigger;
    }

    struct Order {
        address buyer;
        bool closed;
        /// One more than the id of the option it became. Zero when it was cancelled or is still waiting.
        uint64 filledAs;
        OrderTerms terms;
    }

    /// An amount used up against a daily limit. It drains evenly, so there is no reset to wait for.
    struct Meter {
        uint208 used;
        uint48 at;
    }

    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address buyer,uint256 marketId,bool isCall,uint256 strike,uint256 size,uint256 expiry,uint256 premium,uint256 maxPayout,uint256 deadline,uint256 nonce,uint256 forOrder)"
    );
    bytes32 public constant BUY_BACK_TYPEHASH =
        keccak256("BuyBack(uint256 id,uint256 amount,uint256 deadline,bool forExit)");
    uint256 private constant BPS = 10_000;
    /// Smallest and shortest order, in line with what is on sale. An order can be cancelled at once, so this does
    /// not make many of them expensive.
    uint256 public constant MIN_ORDER = 5e6;
    uint256 public constant MIN_ORDER_WAIT = 1 hours;
    uint256 public constant MAX_ORDER_WAIT = 31 days;
    /// strike decimals (8) + size decimals (18) - dollar decimals (6)
    uint256 private constant PAYOUT_SCALE = 1e20;

    /// Chainlink feed that says whether the network itself is up. Zero where there is none.
    IPriceFeed public immutable sequencer;
    address public quoter;
    bool public paused;
    Limits public limits;
    /// Dollars set aside for open options. Never withdrawable by the owner.
    uint256 public locked;

    /// Dollars that wait in open orders. They belong to the buyers and are never part of the reserve.
    uint256 public waiting;

    Market[] public markets;
    Option[] private _options;
    mapping(uint256 marketId => uint256) public lockedIn;
    /// Final price of an option that ran to the end.
    mapping(uint256 id => uint256) public settlementPrice;
    mapping(bytes32 digest => bool) public quoteUsed;
    /// What the buyer was paid for closing early. Zero for options that ran to the end.
    mapping(uint256 id => uint256) public cashedOut;
    mapping(uint256 id => Exit) public exits;
    Order[] private _orders;
    Meter private _risk;
    Meter private _buyBackLoss;

    event MarketAdded(uint256 indexed marketId, address feed, uint32 maxPriceAge, uint32 maxSaleAge, bool marketHours);
    event MarketOpenSet(uint256 indexed marketId, bool open);
    event QuoterSet(address quoter);
    event PausedSet(bool paused);
    event LimitsSet(Limits limits);
    event Withdrawn(address indexed to, uint256 amount);
    event Bought(uint256 indexed id, address indexed buyer, uint256 indexed marketId, uint256 premium);
    event Settled(uint256 indexed id, address indexed buyer, uint256 price, uint256 payout);
    event CashedOut(uint256 indexed id, address indexed buyer, uint256 amount);
    event ExitSet(uint256 indexed id, uint256 takeAt, uint256 stopAt, uint256 stopFloor);
    event OrderPlaced(uint256 indexed orderId, address indexed buyer, uint256 indexed marketId, uint256 premium);
    event OrderFilled(uint256 indexed orderId, uint256 indexed id);
    event OrderCancelled(uint256 indexed orderId);
    event Refunded(uint256 indexed id, address indexed buyer, uint256 premium);

    error BuyingPaused();
    error MarketClosed();
    error NotBuyer();
    error QuoteExpired();
    error QuoteAlreadyUsed();
    error BadSignature();
    error BadTerms();
    error OverLimit();
    error ReserveTooLow();
    error FeedChanged();
    error AlreadyExpired();
    error NotExpired();
    error AlreadyClosed();
    error RefundNotReady();

    constructor(IERC20 usd_, address owner_, address quoter_, IPriceFeed sequencer_, Limits memory limits_)
        EIP712("InkOptionsDesk", "1")
        Payouts(usd_, owner_)
    {
        sequencer = sequencer_;
        _setQuoter(quoter_);
        _setLimits(limits_);
    }

    // ---------------------------------------------------------------- buying

    /// @notice Buys the option described by a signed quote. Works for the quoted buyer only.
    function buy(Quote calldata q, bytes calldata signature) external nonReentrant returns (uint256 id) {
        if (msg.sender != q.buyer) revert NotBuyer();
        if (q.forOrder != 0) revert BadTerms();
        id = _sell(q, signature);
        usd.safeTransferFrom(q.buyer, address(this), q.premium);
        _requireCovered();
    }

    /// @dev Checks a quote and writes the option down. The caller brings the premium and then has to call
    /// `_requireCovered`.
    function _sell(Quote calldata q, bytes calldata signature) private returns (uint256 id) {
        if (paused) revert BuyingPaused();
        if (block.timestamp > q.deadline) revert QuoteExpired();
        bytes32 digest = quoteDigest(q);
        if (quoteUsed[digest]) revert QuoteAlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(quoter, digest, signature)) revert BadSignature();
        _checkTerms(q);

        quoteUsed[digest] = true;
        _use(_risk, q.maxPayout - q.premium, limits.maxDailyRisk);
        locked += q.maxPayout;
        lockedIn[q.marketId] += q.maxPayout;
        if (lockedIn[q.marketId] > limits.maxLockedPerMarket) revert OverLimit();

        id = _options.length;
        _options.push(
            Option({
                buyer: q.buyer,
                marketId: uint16(q.marketId),
                expiry: uint40(q.expiry),
                isCall: q.isCall,
                closed: false,
                phase: markets[q.marketId].feed.currentPhase(),
                strike: q.strike,
                size: q.size,
                premium: q.premium,
                maxPayout: q.maxPayout
            })
        );
        emit Bought(id, q.buyer, q.marketId, q.premium);
    }

    function _requireCovered() private view {
        if (usd.balanceOf(address(this)) < _promised()) revert ReserveTooLow();
    }

    /// @dev Everything in the contract that is not the owner's.
    function _promised() private view returns (uint256) {
        return locked + owedTotal + waiting;
    }

    function _checkTerms(Quote calldata q) private view {
        if (q.marketId >= markets.length || !markets[q.marketId].open) revert MarketClosed();
        Limits memory l = limits;
        if (q.expiry < block.timestamp + l.minDuration || q.expiry > block.timestamp + l.maxDuration) {
            revert BadTerms();
        }
        if (q.premium == 0 || q.size == 0 || q.strike == 0 || q.maxPayout < q.premium) revert BadTerms();
        if (q.size > type(uint128).max || q.strike > type(uint96).max) revert BadTerms();
        if (q.maxPayout > l.maxPayoutPerOption || q.maxPayout > q.premium * l.maxPayoutMultiple) revert OverLimit();

        Market memory m = markets[q.marketId];
        if (m.marketHours && !inMarketHours(q.expiry)) revert BadTerms();
        sequencer.requireSequencerUp();
        uint256 spot = _latestPrice(m);
        if (q.isCall) {
            if (q.strike * BPS < spot * (BPS - l.strikeToleranceBps)) revert BadTerms();
        } else {
            if (q.strike * BPS > spot * (BPS + l.strikeToleranceBps)) revert BadTerms();
        }
    }

    function _latestPrice(Market memory m) private view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = m.feed.latestRoundData();
        if (answer <= 0 || updatedAt + m.maxSaleAge < block.timestamp) revert PriceRounds.StalePrice();
        return uint256(answer);
    }

    // ---------------------------------------------------------------- orders

    /// @notice Leaves money here to buy an option once the terms are good enough.
    function placeOrder(OrderTerms calldata t) external nonReentrant returns (uint256 orderId) {
        if (paused) revert BuyingPaused();
        if (t.marketId >= markets.length || !markets[t.marketId].open) revert MarketClosed();
        if (t.goodUntil < block.timestamp + MIN_ORDER_WAIT || t.goodUntil > block.timestamp + MAX_ORDER_WAIT) {
            revert BadTerms();
        }
        if (t.premium < MIN_ORDER || t.maxPayout < t.premium) revert BadTerms();
        orderId = _orders.length;
        _orders.push(Order({buyer: msg.sender, closed: false, filledAs: 0, terms: t}));
        waiting += t.premium;
        emit OrderPlaced(orderId, msg.sender, t.marketId, t.premium);
        usd.safeTransferFrom(msg.sender, address(this), t.premium);
    }

    /// @notice Buys the option an order asks for. Anyone can call this with a quote signed for the order.
    function fillOrder(uint256 orderId, Quote calldata q, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 id)
    {
        Order storage o = _orders[orderId];
        OrderTerms memory t = o.terms;
        if (o.closed) revert AlreadyClosed();
        if (block.timestamp > t.goodUntil) revert AlreadyExpired();
        if (q.buyer != o.buyer) revert NotBuyer();
        if (q.forOrder != orderId + 1) revert BadTerms();
        if (q.marketId != t.marketId || q.isCall != t.isCall || q.premium != t.premium) revert BadTerms();
        if (q.maxPayout < t.maxPayout || q.expiry < block.timestamp + t.minDuration) revert BadTerms();
        if (!_goodEnough(q, t)) revert BadTerms();

        o.closed = true;
        waiting -= t.premium;
        id = _sell(q, signature);
        o.filledAs = uint64(id + 1);
        emit OrderFilled(orderId, id);
        _requireCovered();
    }

    function _goodEnough(Quote calldata q, OrderTerms memory t) private pure returns (bool) {
        if (q.size == 0 || (q.isCall ? q.strike > t.trigger : q.strike < t.trigger)) return false;
        uint256 unit = Math.mulDiv(q.premium, PAYOUT_SCALE, q.size, Math.Rounding.Ceil);
        // Checked on its own first, so that no absurd size can overflow the sums below.
        if (unit > type(uint128).max || q.strike > type(uint128).max) return false;
        return q.isCall ? q.strike + unit <= t.worstBreakEven : q.strike >= t.worstBreakEven + unit;
    }

    /// @notice Gives the money of an order back. The buyer can always do this, also while sales are paused.
    /// Once the order has run out, anyone can.
    function cancelOrder(uint256 orderId) external nonReentrant {
        Order storage o = _orders[orderId];
        if (o.closed) revert AlreadyClosed();
        if (msg.sender != o.buyer && block.timestamp <= o.terms.goodUntil) revert NotBuyer();
        o.closed = true;
        waiting -= o.terms.premium;
        emit OrderCancelled(orderId);
        _pay(o.buyer, o.terms.premium);
    }

    // --------------------------------------------------------------- cash out

    /// @notice Lets an option be closed without its buyer once it pays enough, or too little. Replaces what was
    /// set before. All zero turns it off.
    function setExit(uint256 id, Exit calldata e) external {
        Option storage o = _options[id];
        if (msg.sender != o.buyer) revert NotBuyer();
        if (o.closed) revert AlreadyClosed();
        if (e.stopFloor > e.stopAt || e.takeAt > o.maxPayout || (e.takeAt != 0 && e.stopAt >= e.takeAt)) {
            revert BadTerms();
        }
        exits[id] = e;
        emit ExitSet(id, e.takeAt, e.stopAt, e.stopFloor);
    }

    /// @dev Whether the buyer has agreed beforehand to be paid this much.
    function _agreed(uint256 id, uint256 amount) private view returns (bool) {
        Exit memory e = exits[id];
        return (e.takeAt != 0 && amount >= e.takeAt) || (amount <= e.stopAt && amount >= e.stopFloor);
    }

    /// @notice Closes an option before it ends, for the amount in a signed offer. Only the buyer can call this,
    /// or anyone when the offer was signed for that and the amount is one the buyer chose with `setExit`. The
    /// money always goes to the buyer.
    /// @dev Always covered: the amount is at most the payout already set aside for this option.
    function cashOut(BuyBack calldata b, bytes calldata signature) external nonReentrant {
        if (paused) revert BuyingPaused();
        Option storage o = _options[b.id];
        if (msg.sender != o.buyer && !(b.forExit && _agreed(b.id, b.amount))) revert NotBuyer();
        if (o.closed) revert AlreadyClosed();
        if (block.timestamp > b.deadline) revert QuoteExpired();
        if (block.timestamp >= o.expiry) revert AlreadyExpired();
        if (b.amount == 0 || b.amount > o.maxPayout) revert BadTerms();
        if (!SignatureChecker.isValidSignatureNow(quoter, buyBackDigest(b), signature)) revert BadSignature();
        sequencer.requireSequencerUp();
        // After a phase change the option may still settle at the old phase's price, not at the live one.
        if (markets[o.marketId].feed.currentPhase() != o.phase) revert FeedChanged();

        if (b.amount > o.premium) _use(_buyBackLoss, b.amount - o.premium, limits.maxDailyBuyBackLoss);
        cashedOut[b.id] = b.amount;
        _close(o);
        emit CashedOut(b.id, o.buyer, b.amount);
        usd.safeTransfer(o.buyer, b.amount);
    }

    /// @dev Adds to a meter that drains by `limit` a day, and refuses to go over `limit`.
    function _use(Meter storage m, uint256 amount, uint256 limit) private {
        uint256 used = _used(m, limit) + amount;
        if (used > limit) revert OverLimit();
        (m.used, m.at) = (uint208(used), uint48(block.timestamp));
    }

    function _used(Meter storage m, uint256 limit) private view returns (uint256) {
        uint256 drained = (limit * (block.timestamp - m.at)) / 1 days;
        return m.used > drained ? m.used - drained : 0;
    }

    // ------------------------------------------------------------ settlement

    /// @notice Pays an expired option to its buyer. Anyone can call this, and it cannot be paused.
    /// The price is the last one the feed published at or before expiry.
    /// @param rounds The feed round in force at expiry. More than one only after a phase change.
    function settle(uint256 id, uint80[] calldata rounds) external nonReentrant returns (uint256 payout) {
        Option storage o = _options[id];
        if (o.closed) revert AlreadyClosed();
        if (block.timestamp <= o.expiry) revert NotExpired();
        Market memory m = markets[o.marketId];
        uint256 price = m.feed.priceAt(o.phase, o.expiry, m.maxPriceAge, rounds);
        if (price == 0) revert PriceRounds.StalePrice();
        settlementPrice[id] = price;
        payout = payoutAt(id, price);
        _close(o);
        emit Settled(id, o.buyer, price, payout);
        _pay(o.buyer, payout);
    }

    /// @notice Returns the premium when the feed never gave a usable settlement price. An option that has
    /// one can only be settled, however long nobody does so.
    /// @param rounds Proof: the round in force at expiry for every phase from the option's own on.
    function refund(uint256 id, uint80[] calldata rounds) external nonReentrant {
        Option storage o = _options[id];
        if (o.closed) revert AlreadyClosed();
        if (block.timestamp <= o.expiry + PriceRounds.REFUND_WAIT) revert RefundNotReady();
        Market memory m = markets[o.marketId];
        if (!m.feed.noPriceAt(o.phase, o.expiry, m.maxPriceAge, rounds)) revert RefundNotReady();
        _close(o);
        emit Refunded(id, o.buyer, o.premium);
        _pay(o.buyer, o.premium);
    }

    function _close(Option storage o) private {
        o.closed = true;
        locked -= o.maxPayout;
        lockedIn[o.marketId] -= o.maxPayout;
    }

    // ----------------------------------------------------------------- views

    function payoutAt(uint256 id, uint256 price) public view returns (uint256) {
        Option storage o = _options[id];
        uint256 move = o.isCall ? (price > o.strike ? price - o.strike : 0) : (price < o.strike ? o.strike - price : 0);
        uint256 raw = (o.size * move) / PAYOUT_SCALE;
        return raw < o.maxPayout ? raw : o.maxPayout;
    }

    function getOption(uint256 id) external view returns (Option memory) {
        return _options[id];
    }

    function optionCount() external view returns (uint256) {
        return _options.length;
    }

    function getOrder(uint256 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    function orderCount() external view returns (uint256) {
        return _orders.length;
    }

    function marketCount() external view returns (uint256) {
        return markets.length;
    }

    /// @notice Dollars not promised to any open option, waiting in an order or kept for anyone.
    function freeReserve() public view returns (uint256) {
        uint256 balance = usd.balanceOf(address(this));
        uint256 promised = _promised();
        return balance > promised ? balance - promised : 0;
    }

    /// @notice How much of each daily limit is in use right now.
    function dailyUse() external view returns (uint256 risk, uint256 buyBackLoss) {
        return (_used(_risk, limits.maxDailyRisk), _used(_buyBackLoss, limits.maxDailyBuyBackLoss));
    }

    /// @notice Monday to Friday, 15:00 to 20:00 UTC: inside normal New York hours in summer and winter.
    /// Says nothing about holidays and early closes.
    function inMarketHours(uint256 time) public pure returns (bool) {
        uint256 day = (time / 1 days + 3) % 7; // 0 is Monday
        uint256 second = time % 1 days;
        return day < 5 && second >= 15 hours && second <= 20 hours;
    }

    function quoteDigest(Quote calldata q) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(QUOTE_TYPEHASH, q)));
    }

    function buyBackDigest(BuyBack calldata b) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(BUY_BACK_TYPEHASH, b)));
    }

    // ----------------------------------------------------------------- owner

    function withdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount > freeReserve()) revert ReserveTooLow();
        emit Withdrawn(to, amount);
        usd.safeTransfer(to, amount);
    }

    /// @param feed A standard Chainlink proxy, never an SVR one. See PriceRounds.
    /// @dev A market's feed can never be changed, so open options cannot be repriced by the owner.
    function addMarket(IPriceFeed feed, uint32 maxPriceAge, uint32 maxSaleAge, bool marketHours)
        external
        onlyOwner
        returns (uint256 marketId)
    {
        marketId = markets.length;
        if (feed.decimals() != 8 || maxPriceAge == 0 || maxSaleAge == 0 || marketId > type(uint16).max) {
            revert BadConfig();
        }
        markets.push(Market(feed, maxPriceAge, maxSaleAge, marketHours, true));
        emit MarketAdded(marketId, address(feed), maxPriceAge, maxSaleAge, marketHours);
    }

    function setMarketOpen(uint256 marketId, bool open) external onlyOwner {
        markets[marketId].open = open;
        emit MarketOpenSet(marketId, open);
    }

    function setQuoter(address quoter_) external onlyOwner {
        _setQuoter(quoter_);
    }

    /// @notice Stops new sales and early closes, for when the quoter key is stolen. Settlement and refunds
    /// keep working.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setLimits(Limits calldata limits_) external onlyOwner {
        _setLimits(limits_);
    }

    function _setQuoter(address quoter_) private {
        if (quoter_ == address(0)) revert BadConfig();
        quoter = quoter_;
        emit QuoterSet(quoter_);
    }

    function _setLimits(Limits memory l) private {
        if (
            l.minDuration == 0 || l.maxDuration < l.minDuration || l.strikeToleranceBps >= BPS
                || l.maxPayoutMultiple == 0 || l.maxDailyRisk > type(uint128).max
                || l.maxDailyBuyBackLoss > type(uint128).max
        ) {
            revert BadConfig();
        }
        limits = l;
        emit LimitsSet(l);
    }
}
