// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Challenges} from "../src/Challenges.sol";
import {INadoEndpoint, NadoFeed} from "../src/NadoFeed.sol";
import {IPriceFeed, PriceRounds} from "../src/PriceRounds.sol";

contract Dollar {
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

/// The parts of Nado's Endpoint on Ink (implementation 0x4a8971e70dc803890c3559c8fdbf81b78d8a2592) that matter
/// here, with the same names, signatures and counter behaviour: the sequencer adds one to nSubmissions for each
/// transaction it writes, and executeSlowModeTransaction(), which anyone may call once a queued entry is three
/// days old, also adds one to nSubmissions and one to txUpTo, and never touches a price.
contract NadoLike {
    struct SlowModeTx {
        uint64 executableAt;
        address sender;
        bytes tx;
    }

    uint64 public nSubmissions = 1;
    uint64 private _txCount;
    uint64 private _txUpTo;
    mapping(uint64 => SlowModeTx) private _slow;
    mapping(uint32 => int128) private _prices;

    /// Stands for the sequencer's submitTransactionsChecked with one UpdatePrice.
    function sequencerWrites(uint32 id, int128 price) external {
        _prices[id] = price;
        nSubmissions += 1;
    }

    /// Stands for submitSlowModeTransaction / depositCollateral: open to anyone.
    function submitSlowModeTransaction(bytes calldata transaction) external {
        _slow[_txCount++] = SlowModeTx(uint64(block.timestamp) + 3 days, msg.sender, transaction);
    }

    function executeSlowModeTransaction() external {
        require(_txUpTo < _txCount, "NSMTR");
        SlowModeTx memory txn = _slow[_txUpTo];
        delete _slow[_txUpTo++];
        require(txn.executableAt <= block.timestamp, "STTR");
        nSubmissions += 1;
    }

    function getSlowModeTx(uint64 idx) external view returns (SlowModeTx memory, uint64, uint64) {
        return (_slow[idx], _txUpTo, _txCount);
    }

    function getPriceX18(uint32 id) external view returns (int128 price) {
        price = _prices[id];
        require(price != 0, "IP");
    }
}

contract SlowModeStampTest is Test {
    NadoLike nado = new NadoLike();
    Dollar usd = new Dollar();
    NadoFeed feed;
    Challenges bets;
    address maker = address(0xA11CE);
    address taker = address(0xB0B);

    function setUp() public {
        vm.warp(1_800_000_000);
        nado.sequencerWrites(2, 50_000e18);
        feed = new NadoFeed(INadoEndpoint(address(nado)), 2, "BTC / USD (Nado)");
        bets = new Challenges(IERC20(address(usd)), address(this), IPriceFeed(address(0)), 1e6, 100e6, 0);
        bets.addMarket(feed, 10 minutes);
        usd.mint(maker, 100e6);
        usd.mint(taker, 100e6);
        vm.prank(maker);
        usd.approve(address(bets), type(uint256).max);
        vm.prank(taker);
        usd.approve(address(bets), type(uint256).max);
    }

    /// Nado has stopped. Somebody who is not Nado must not be able to make its last price look new.
    function test_slowModeExecutionDoesNotMakeADeadPriceNew() public {
        skip(60);
        nado.sequencerWrites(2, 50_500e18);
        feed.record();
        // From here on the sequencer writes nothing.
        nado.submitSlowModeTransaction(hex"0d");
        nado.submitSlowModeTransaction(hex"0d");
        skip(3 days);
        uint256 last = feed.last();
        assertEq(feed.record(), last);
        for (uint256 i; i < 2; i++) {
            skip(1 hours);
            nado.executeSlowModeTransaction();
            assertEq(feed.record(), last);
        }
    }

    /// A bet that ends four days into Nado's outage has no price near its end, so both stakes go back.
    function test_betThatEndsInAnOutageIsRefundedNotWon() public {
        vm.prank(maker);
        uint256 id = bets.create(0, true, 100e6, 4 days, 1 hours, address(0));
        vm.prank(taker);
        bets.accept(id);
        // The price is looked at once after joining, so that the next one is known to be written later.
        skip(1);
        nado.sequencerWrites(4, 1_500e18);
        feed.record();
        skip(30);
        nado.sequencerWrites(4, 1_500e18);
        feed.record();
        skip(1);
        nado.sequencerWrites(2, 50_100e18);
        bets.start(id, feed.record());
        skip(60);
        nado.sequencerWrites(2, 50_500e18);
        feed.record();
        // Nado stops with the maker ahead. The maker queues one slow-mode entry, which costs a dollar on Ink.
        vm.prank(maker);
        nado.submitSlowModeTransaction(hex"0d");
        uint256 end = bets.endsAt(id);
        vm.warp(end - 60);
        vm.startPrank(maker);
        nado.executeSlowModeTransaction();
        try feed.record() {} catch {}
        vm.stopPrank();

        uint80[] memory rounds = new uint80[](1);
        rounds[0] = uint80(feed.last());
        vm.warp(end + 1);
        vm.expectRevert(PriceRounds.StalePrice.selector);
        bets.finish(id, rounds);
        vm.warp(end + 1 days + 1);
        bets.refund(id, rounds);
        assertEq(usd.balanceOf(maker), 100e6);
        assertEq(usd.balanceOf(taker), 100e6);
    }
}
