// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Challenges} from "../src/Challenges.sol";
import {INadoEndpoint, NadoFeed} from "../src/NadoFeed.sol";
import {IPriceFeed} from "../src/PriceRounds.sol";

contract Usd {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Nado's Endpoint as NadoFeed reads it: the counter moves with everything the sequencer writes, the price
/// of one product only when the sequencer writes that price. Nothing is queued, so `done` stays zero.
contract MockNado is INadoEndpoint {
    uint64 public nSubmissions = 1;
    mapping(uint32 => int128) public prices;

    function writePrice(uint32 id, int128 price) external {
        prices[id] = price;
        nSubmissions += 1;
    }

    function writeSomethingElse() external {
        nSubmissions += 1;
    }

    function getSlowModeTx(uint64) external pure returns (SlowModeTx memory, uint64, uint64) {}

    function getPriceX18(uint32 id) external view returns (int128 price) {
        price = prices[id];
        require(price != 0, "IP");
    }
}

/// Challenges: "The starting price is the first one published at least START_MARGIN after the bet is
/// accepted, so neither side can know it in advance." With NadoFeed the margin is measured against the time
/// a round was copied, and the time Nado wrote the price only has to be later than acceptedAt.
contract StartMarginProof is Test {
    int128 constant OLD = 50_000e18;
    int128 constant INSIDE = 50_040e18;
    int128 constant LATER = 50_100e18;

    Usd usd = new Usd();
    MockNado nado = new MockNado();
    NadoFeed feed;
    Challenges bets;
    address maker = address(0xA11CE);
    address taker = address(0xB0B);
    uint256 id;
    uint256 acceptedAt;

    function setUp() public {
        vm.warp(1_800_000_000);
        nado.writePrice(2, OLD);
        feed = new NadoFeed(INadoEndpoint(address(nado)), 2, "BTC / USD (Nado)");
        bets = new Challenges(IERC20(address(usd)), address(this), IPriceFeed(address(0)), 1e6, 100e6, 0);
        bets.addMarket(feed, 30 minutes);
        usd.mint(maker, 100e6);
        usd.mint(taker, 100e6);
        vm.prank(maker);
        usd.approve(address(bets), type(uint256).max);
        vm.prank(taker);
        usd.approve(address(bets), type(uint256).max);

        vm.prank(maker);
        id = bets.create(0, true, 100e6, 15 minutes, 1 hours, address(0));
        vm.warp(block.timestamp + 100);
        vm.prank(taker);
        bets.accept(id);
        acceptedAt = block.timestamp;

        // Somebody looks at the price one second after accepting, as the server does.
        vm.warp(acceptedAt + 1);
        nado.writeSomethingElse();
        feed.record();
        // Nado writes this market's price two seconds after accepting, 28 seconds inside the margin.
        vm.warp(acceptedAt + 2);
        nado.writePrice(2, INSIDE);
    }

    function _startedAt(int128 priceX18) internal view returns (bool) {
        Challenges.Challenge memory c = bets.getChallenge(id);
        return c.status == Challenges.Status.Live && c.startPrice == uint128(uint256(int256(priceX18 / 1e10)));
    }

    /// Nobody copies inside the margin. The first copy after it carries the price written inside it.
    function test_priceWrittenInsideTheMarginDoesNotStartTheBet() public {
        vm.warp(acceptedAt + 31);
        nado.writeSomethingElse();
        uint80 round = feed.record();
        try bets.start(id, round) {} catch {}
        assertFalse(_startedAt(INSIDE), "the bet started at a price Nado wrote 28 seconds before the margin ended");
    }

    /// The price is copied inside the margin and stays. The copy made after REFRESH starts the bet with it.
    function test_priceCopiedInsideTheMarginDoesNotStartTheBetAfterRefresh() public {
        vm.warp(acceptedAt + 10);
        uint80 inside = feed.record();
        (,,, uint256 at,) = feed.getRoundData(inside);
        assertLe(at, acceptedAt + bets.START_MARGIN());
        vm.warp(acceptedAt + 10 + feed.REFRESH());
        nado.writeSomethingElse();
        uint80 round = feed.record();
        assertEq(round, inside + 1);
        try bets.start(id, round) {} catch {}
        assertFalse(_startedAt(INSIDE), "the bet started 20 minutes later at the price written inside the margin");
    }

    /// A price written after the margin, with the old one seen after the margin, must still start the bet.
    function test_priceWrittenAfterTheMarginStartsTheBet() public {
        vm.warp(acceptedAt + 20);
        feed.record();
        vm.warp(acceptedAt + 31);
        nado.writeSomethingElse();
        feed.record();
        vm.warp(acceptedAt + 40);
        nado.writePrice(2, LATER);
        vm.warp(acceptedAt + 41);
        uint80 round = feed.record();
        bets.start(id, round);
        assertTrue(_startedAt(LATER), "a price written after the margin did not start the bet");
    }

    /// Nado writes nothing around the end of the margin, and then this price first of all. It starts the bet.
    function test_firstWriteAfterTheMarginStartsTheBet() public {
        for (uint256 i = 24; i <= 30; i++) {
            vm.warp(acceptedAt + i);
            feed.record();
        }
        nado.writePrice(2, LATER);
        vm.warp(acceptedAt + 31);
        bets.start(id, feed.record());
        assertTrue(_startedAt(LATER), "the first price after the margin did not start the bet");
    }
}
