// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IPriceFeed} from "./PriceRounds.sol";

/// The part of Nado's Endpoint contract that is used here.
interface INadoEndpoint {
    /// Nado's oracle price, 18 decimals. Reverts for a product without one. Not a view: it emits an event.
    function getPriceX18(uint32 productId) external returns (int128);
    /// Goes up with everything Nado writes to the network, several times a second.
    function nSubmissions() external view returns (uint64);
}

/// @title One market's price on Nado, kept as rounds that can be looked up later.
/// @notice Nado stores its current oracle price on Ink, but not when it was written or what it was before.
/// Anyone may call `record`, which copies the current price into a new round stamped with the block time.
/// Nobody can choose the price, and nobody can change a round, so whoever dislikes the last round before a
/// moment could have recorded a later one.
/// @dev There is no owner. Nado can upgrade its own contract, so this trusts Nado exactly as holding a
/// position there does. All rounds are in phase zero. See PriceRounds.
contract NadoFeed is IPriceFeed {
    struct Round {
        uint128 answer;
        uint64 at;
        uint64 submissions;
    }

    error NadoStopped();
    error BadPrice();

    event Recorded(uint80 indexed roundId, uint256 answer);

    uint8 public constant decimals = 8;
    INadoEndpoint public immutable nado;
    uint32 public immutable productId;
    string public description;
    uint64 public last;
    mapping(uint256 => Round) private _rounds;

    constructor(INadoEndpoint nado_, uint32 productId_, string memory description_) {
        nado = nado_;
        productId = productId_;
        description = description_;
        record();
    }

    /// @notice Copies Nado's price into a new round.
    /// @dev Nado's price carries no time. If Nado has written nothing at all since the last round, it has
    /// stopped, and its old price must not be stamped as a new one. So when Nado stops, at most one more
    /// round can be made, with the last price it wrote.
    function record() public returns (uint80 roundId) {
        uint64 submissions = nado.nSubmissions();
        uint64 previous = last;
        if (previous != 0 && _rounds[previous].submissions == submissions) revert NadoStopped();
        int256 price = int256(nado.getPriceX18(productId)) / 1e10;
        if (price <= 0) revert BadPrice();
        // Below 2**127 / 1e10, so it fits.
        _rounds[previous + 1] = Round(uint128(uint256(price)), uint64(block.timestamp), submissions);
        last = previous + 1;
        roundId = previous + 1;
        emit Recorded(roundId, uint256(price));
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(last);
    }

    /// @notice All zero for a round that does not exist.
    function getRoundData(uint80 id) public view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = _rounds[id];
        return (id, int256(uint256(r.answer)), r.at, r.at, id);
    }
}
