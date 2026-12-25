// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {INadoEndpoint, NadoFeed} from "../src/NadoFeed.sol";
import {IPriceFeed, PriceRounds} from "../src/PriceRounds.sol";

contract FakeNado is INadoEndpoint {
    uint64 public nSubmissions = 1;
    mapping(uint32 => int128) public prices;

    function set(uint32 id, int128 price) external {
        prices[id] = price;
        nSubmissions++;
    }

    uint64 public done;

    /// A queued request that somebody carried out. It moves both counters and no price.
    function carryOut() external {
        done++;
        nSubmissions++;
    }

    function getSlowModeTx(uint64) external view returns (SlowModeTx memory none, uint64, uint64) {
        return (none, done, done);
    }

    function getPriceX18(uint32 id) external view returns (int128 price) {
        price = prices[id];
        require(price != 0, "IP");
    }
}

contract NadoFeedTest is Test {
    using PriceRounds for IPriceFeed;

    FakeNado nado = new FakeNado();
    NadoFeed feed;

    function setUp() public {
        vm.warp(1_800_000_000);
        nado.set(2, 50_000e18);
        feed = new NadoFeed(nado, 2, "BTC / USD (Nado)");
    }

    function _record(int128 price) private returns (uint80) {
        nado.set(2, price);
        return feed.record();
    }

    function test_firstRoundIsWrittenAtOnce() public view {
        (uint80 id, int256 answer, uint256 seen, uint256 at,) = feed.latestRoundData();
        assertEq(id, 1);
        assertEq(answer, 50_000e8);
        assertEq(seen, 0, "nobody knows when it was written");
        assertEq(at, block.timestamp);
    }

    function test_refusesAProductWithoutAPrice() public {
        vm.expectRevert(bytes("IP"));
        new NadoFeed(nado, 3, "none");
    }

    function test_anyoneMayRecordAndNobodyPicksThePrice() public {
        nado.set(2, 51_234.56789e18);
        vm.warp(block.timestamp + 60);
        vm.prank(address(0xBEEF));
        assertEq(feed.record(), 2);
        (, int256 answer,, uint256 at,) = feed.getRoundData(2);
        assertEq(answer, 5_123_456_789_000);
        assertEq(at, block.timestamp);
    }

    /// When Nado stops, its last price must not look new.
    function test_noNewRoundWhileNadoHasStopped() public {
        uint256 first = block.timestamp;
        for (uint256 i; i < 2; i++) {
            skip(1 hours);
            assertEq(feed.record(), 1);
            nado.carryOut();
            assertEq(feed.record(), 1);
            assertEq(feed.checkedAt(), block.timestamp, "still the same price, which is true");
        }
        (,,, uint256 at,) = feed.latestRoundData();
        assertEq(at, first, "but not a new one");
        // Something else moved, so Nado is alive and an unchanged price is a real one.
        nado.set(4, 1_500e18);
        assertEq(feed.record(), 2);
        (, int256 answer,,,) = feed.latestRoundData();
        assertEq(answer, 50_000e8);
    }

    function test_anUnchangedPriceIsOnlyCopiedAgainWhenTheRoundIsOld() public {
        uint256 first = block.timestamp;
        skip(10 minutes);
        assertEq(_record(50_000e18), 1);
        assertEq(feed.checkedAt(), block.timestamp);
        (,,, uint256 at,) = feed.latestRoundData();
        assertEq(at, first, "the round itself does not change");
        skip(10 minutes);
        assertEq(_record(50_000e18), 2);
        (,, uint256 writtenAfter,,) = feed.latestRoundData();
        assertEq(writtenAfter, 0, "still not known");
    }

    function test_saysAfterWhichMomentAPriceWasWritten() public {
        skip(60);
        _record(50_000e18);
        uint256 seen = block.timestamp;
        skip(60);
        _record(50_100e18);
        (,, uint256 writtenAfter, uint256 at,) = feed.latestRoundData();
        assertEq(writtenAfter, seen);
        assertEq(at, seen + 60);
        skip(20 minutes);
        _record(50_100e18);
        (,, writtenAfter, at,) = feed.latestRoundData();
        assertEq(writtenAfter, seen, "copying it again does not make it newer");
        assertEq(at, seen + 60 + 20 minutes);
    }

    function test_refusesZeroNegativeAndDustPrices() public {
        int128[2] memory bad = [int128(-1e18), int128(1e10 - 1)];
        for (uint256 i; i < bad.length; i++) {
            nado.set(2, bad[i]);
            vm.expectRevert(NadoFeed.BadPrice.selector);
            feed.record();
        }
    }

    function test_unknownRoundsReadAsNeverPublished() public view {
        uint80[3] memory ids = [uint80(0), 2, uint80(1) << 64 | 1];
        for (uint256 i; i < ids.length; i++) {
            (, int256 answer,, uint256 at,) = feed.getRoundData(ids[i]);
            assertEq(answer, 0);
            assertEq(at, 0);
        }
    }

    function testFuzz_keepsEveryRoundAsItWas(int128[8] memory prices, uint16[8] memory waits) public {
        uint256[8] memory at;
        for (uint256 i; i < 8; i++) {
            prices[i] = int128(bound(prices[i], 1e10, type(int128).max));
            // Two equal prices in a row share a round, so keep them apart here.
            if (prices[i] / 1e10 == (i == 0 ? int128(50_000e8) : prices[i - 1] / 1e10)) {
                prices[i] += prices[i] > type(int128).max - 1e10 ? -int128(1e10) : int128(1e10);
            }
            skip(waits[i]);
            _record(prices[i]);
            at[i] = block.timestamp;
        }
        for (uint256 i; i < 8; i++) {
            (, int256 answer,, uint256 stamped,) = feed.getRoundData(uint80(i + 2));
            assertEq(answer, prices[i] / 1e10);
            assertEq(stamped, at[i]);
        }
    }

    function priceAt(uint256 time, uint80[] calldata rounds) external view returns (uint256) {
        return IPriceFeed(feed).priceAt(0, time, 10 minutes, rounds);
    }

    /// The contracts accept only the last round at or before the moment, also with several in one second.
    function test_onlyTheLastRoundBeforeTheEndCounts() public {
        uint256 end = block.timestamp + 100;
        vm.warp(end - 20);
        _record(50_100e18);
        vm.warp(end);
        _record(50_200e18);
        _record(50_300e18);
        vm.warp(end + 1);
        _record(60_000e18);
        uint80[] memory rounds = new uint80[](1);
        for (uint80 id = 1; id <= 5; id++) {
            rounds[0] = id;
            if (id == 4) {
                assertEq(this.priceAt(end, rounds), 50_300e8);
            } else {
                vm.expectRevert(PriceRounds.WrongRound.selector);
                this.priceAt(end, rounds);
            }
        }
    }

    /// Whoever calls and whenever: a round holds the price Nado had at that moment, and never claims that it
    /// is newer than it is.
    function testFuzz_neverClaimsThatAPriceIsNewer(uint256 seed) public {
        uint256 written = block.timestamp;
        int128 price = 50_000e18;
        for (uint256 i; i < 40; i++) {
            seed = uint256(keccak256(abi.encode(seed)));
            skip(seed % 700);
            if (seed >> 20 & 3 == 0) {
                int128 next = 50_000e18 + int128(int256(seed >> 30 & 3)) * 1e18;
                if (next != price) (price, written) = (next, block.timestamp);
                nado.set(2, next);
            } else if (seed >> 50 & 1 == 0) {
                nado.set(4, 1e18);
            } // and otherwise Nado writes nothing at all
            if (seed >> 40 & 1 == 0) continue;
            feed.record();
            (, int256 answer, uint256 writtenAfter, uint256 at,) = feed.latestRoundData();
            assertEq(answer, price / 1e10);
            assertLe(writtenAfter, written);
            assertLe(at, block.timestamp);
        }
    }
}

/// Runs against Nado itself on Ink.
contract NadoFeedOnInkTest is Test {
    INadoEndpoint constant NADO = INadoEndpoint(0x05ec92D78ED421f3D3Ada77FFdE167106565974E);

    function test_readsEveryMarketOnInk() public {
        vm.createSelectFork("ink");
        uint8[23] memory ids =
            [2, 4, 8, 16, 28, 18, 36, 124, 192, 136, 140, 138, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        for (uint256 i; i < ids.length && ids[i] != 0; i++) {
            NadoFeed feed = new NadoFeed(NADO, ids[i], "test");
            (, int256 answer,, uint256 at,) = feed.latestRoundData();
            assertGt(answer, 0);
            assertEq(at, block.timestamp);
            assertEq(feed.record(), 1);
        }
    }
}
