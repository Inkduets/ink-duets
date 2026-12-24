// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Challenges} from "../src/Challenges.sol";
import {INadoEndpoint, NadoFeed} from "../src/NadoFeed.sol";
import {IPriceFeed} from "../src/PriceRounds.sol";

contract Dollar is ERC20("Dollar", "USD") {
    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Nado's Endpoint as it behaves on Ink: the counter moves with everything the sequencer writes, the
/// price of one product only when the sequencer writes that price.
contract QuietNado is INadoEndpoint {
    event PriceQuery(uint32 productId);

    uint64 public nSubmissions = 1;
    mapping(uint32 => int128) public prices;

    function writePrice(uint32 id, int128 price) external {
        prices[id] = price;
        nSubmissions += 1;
    }

    function getSlowModeTx(uint64) external pure returns (SlowModeTx memory, uint64, uint64) {}

    function writeSomethingElse() external {
        nSubmissions += 1;
    }

    function getPriceX18(uint32 id) external returns (int128 price) {
        price = prices[id];
        require(price != 0, "IP");
        emit PriceQuery(id);
    }
}

contract StartPriceKnownTest is Test {
    Dollar usd = new Dollar();
    QuietNado nado = new QuietNado();
    NadoFeed feed;
    Challenges bets;
    address maker = address(0xA11CE);
    address taker = address(0xB0B);

    function setUp() public {
        vm.warp(1_800_000_000);
        nado.writePrice(2, 48_404.15e18);
        feed = new NadoFeed(nado, 2, "BTC / USD (Nado)");
        bets = new Challenges(usd, address(this), IPriceFeed(address(0)), 1e6, 100e6, 0);
        bets.addMarket(feed, 10 minutes);
        for (uint256 i; i < 2; i++) {
            address who = i == 0 ? maker : taker;
            usd.mint(who, 100e6);
            vm.prank(who);
            usd.approve(address(bets), 100e6);
        }
    }

    /// Challenges: "The starting price is the first one published at least START_MARGIN after the bet is
    /// accepted, so neither side can know it in advance", and in _startPrice: "The feed must also have
    /// looked at the market after the bet was accepted."
    function test_betDoesNotStartAtAPriceNadoWroteBeforeItWasAccepted() public {
        vm.prank(maker);
        uint256 id = bets.create(0, false, 100e6, 15 minutes, 1 hours, address(0));

        // Nado writes a new price. It is on the network for everyone to read, and Nado will not write
        // this market's price again for a while (measured on Ink: 21 to 130 seconds for BTC).
        vm.warp(block.timestamp + 100);
        nado.writePrice(2, 48_457.85e18);
        uint256 written = block.timestamp;

        // The taker reads it, and only then accepts.
        vm.warp(written + 10);
        vm.prank(taker);
        bets.accept(id);
        uint256 acceptedAt = block.timestamp;
        assertGt(acceptedAt, written);

        // Somebody looks at the price after joining, as the server does. That does not make it a new one.
        vm.warp(acceptedAt + 5);
        nado.writeSomethingElse();
        feed.record();

        // Nado goes on writing other things. The margin passes, the price is copied.
        vm.warp(acceptedAt + 15);
        nado.writeSomethingElse();
        vm.warp(acceptedAt + 31);
        uint80 round = feed.record();

        try bets.start(id, round) {} catch {}
        Challenges.Challenge memory c = bets.getChallenge(id);
        assertTrue(
            c.status != Challenges.Status.Live || c.startPrice != 48_457.85e8,
            "the bet started at the price that was on the network before it was accepted"
        );

        // The next price Nado writes does start it.
        vm.warp(acceptedAt + 200);
        nado.writePrice(2, 48_500e18);
        bets.start(id, feed.record());
        assertEq(bets.getChallenge(id).startPrice, 48_500e8);
    }
}
