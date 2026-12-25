// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IPriceFeed} from "./PriceRounds.sol";

/// The part of Nado's Endpoint contract that is used here.
interface INadoEndpoint {
    struct SlowModeTx {
        uint64 executableAt;
        address sender;
        bytes tx;
    }

    /// Nado's oracle price, 18 decimals. Reverts for a product without one. Not a view: it emits an event.
    function getPriceX18(uint32 productId) external returns (int128);
    /// Goes up by one with everything Nado's sequencer writes, and with every queued request that is carried out.
    function nSubmissions() external view returns (uint64);
    /// `done` goes up by one with every queued request that is carried out, by the sequencer or, after three
    /// days, by anyone.
    function getSlowModeTx(uint64 index) external view returns (SlowModeTx memory, uint64 done, uint64 count);
}

/// @title One market's price on Nado, kept as rounds that can be looked up later.
/// @notice Nado stores its current oracle price on Ink, but not when it was written or what it was before.
/// Anyone may call `record`. When the price is new it goes into a new round stamped with the block time.
/// Nobody can make up a price or change a round. But the last round before a moment is made by whoever calls
/// last, who sees the price before calling, so a fair result at a moment needs somebody to call right up to it.
/// The server of the app does.
/// @dev There is no owner. Nado can upgrade its own contract, so this trusts Nado exactly as holding a
/// position there does. All rounds are in phase zero. See PriceRounds.
contract NadoFeed is IPriceFeed {
    struct Round {
        uint128 answer;
        uint64 at;
        /// The price was written after this. Zero when that is not known.
        uint64 writtenAfter;
    }

    error BadPrice();

    event Recorded(uint80 indexed roundId, uint256 answer);

    /// An unchanged price gets a new round only when the last one is this old. A price is therefore good for
    /// longer than this, and markets must allow for it in their maximum age.
    uint256 public constant REFRESH = 20 minutes;
    uint8 public constant decimals = 8;
    INadoEndpoint public immutable nado;
    uint32 public immutable productId;
    string public description;

    uint64 public last;
    /// When the price in the last round was last seen to be still the current one.
    uint64 public checkedAt;
    /// How much Nado's sequencer had written by then.
    uint64 public writes;
    mapping(uint256 => Round) private _rounds;

    constructor(INadoEndpoint nado_, uint32 productId_, string memory description_) {
        nado = nado_;
        productId = productId_;
        description = description_;
        record();
    }

    /// @notice Copies Nado's price into a new round if it has changed, and otherwise notes that it has not.
    /// @return roundId The last round after this call.
    /// @dev Nado's price carries no time. If its sequencer has written nothing at all since the last call, it
    /// may have stopped, and its old price must not be stamped as a new one. So when Nado stops, at most one more
    /// round is made. Queued requests are left out of the count, because anyone can carry those out.
    function record() public returns (uint80 roundId) {
        int256 price = int256(nado.getPriceX18(productId)) / 1e10;
        if (price <= 0) revert BadPrice();
        // Below 2**127 / 1e10, so it fits.
        uint128 answer = uint128(uint256(price));
        uint64 count = _sequencerWrites();

        uint64 id = last;
        Round memory previous = _rounds[id];
        if (id != 0 && count <= writes) {
            // Nothing was written, so the price is still the one last seen. That is worth knowing, but no new round.
            if (answer == previous.answer) checkedAt = uint64(block.timestamp);
            return id;
        }
        // A price that differs from the one last seen was written since then. One that does not may be older.
        uint64 writtenAfter = id != 0 && answer != previous.answer ? checkedAt : previous.writtenAfter;
        (checkedAt, writes) = (uint64(block.timestamp), count);
        if (id != 0 && answer == previous.answer && block.timestamp < previous.at + REFRESH) return id;

        last = ++id;
        _rounds[id] = Round(answer, uint64(block.timestamp), writtenAfter);
        emit Recorded(id, answer);
        return id;
    }

    function _sequencerWrites() private view returns (uint64) {
        (, uint64 done,) = nado.getSlowModeTx(type(uint64).max);
        return nado.nSubmissions() - done;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(last);
    }

    /// @notice All zero for a round that does not exist. The third value, which Chainlink uses for the time the
    /// market was looked at, is a time after which Nado wrote this price. It is never later than the truth.
    function getRoundData(uint80 id) public view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = _rounds[id];
        return (id, int256(uint256(r.answer)), r.writtenAfter, r.at, id);
    }
}
