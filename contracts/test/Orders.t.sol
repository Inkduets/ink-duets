// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Test} from "forge-std/Test.sol";
import {OptionsDesk} from "../src/OptionsDesk.sol";
import {Payouts} from "../src/Payouts.sol";
import {Fixture, Handler} from "./OptionsDesk.t.sol";

abstract contract OrderFixture is Fixture {
    address keeper = makeAddr("keeper");

    /// $100 on a call once the price is 48,000, with a breakeven of at most 50,000.
    function terms() internal view returns (OptionsDesk.OrderTerms memory) {
        return OptionsDesk.OrderTerms({
            marketId: 0,
            isCall: true,
            goodUntil: uint40(block.timestamp + 7 days),
            minDuration: 2 days,
            premium: 100e6,
            maxPayout: 500e6,
            worstBreakEven: 50_000e8,
            trigger: 48_000e8
        });
    }

    function place(OptionsDesk.OrderTerms memory t) internal returns (uint256) {
        vm.prank(buyer);
        return desk.placeOrder(t);
    }

    /// Breakeven 48,000 + 100 / 0.07 = 49,428.57
    function good() internal returns (OptionsDesk.Quote memory q) {
        q = quote(true);
        q.strike = 48_000e8;
    }

    function fill(uint256 orderId, OptionsDesk.Quote memory q) internal returns (uint256) {
        q.forOrder = orderId + 1;
        bytes memory sig = sign(q, QUOTER_KEY);
        vm.prank(keeper);
        return desk.fillOrder(orderId, q, sig);
    }

    function expectFillRevert(uint256 orderId, OptionsDesk.Quote memory q, bytes4 err) internal {
        q.forOrder = orderId + 1;
        bytes memory sig = sign(q, QUOTER_KEY);
        vm.expectRevert(err);
        vm.prank(keeper);
        desk.fillOrder(orderId, q, sig);
    }

    function drop() internal {
        feed.push(48_000e8, block.timestamp);
    }
}

contract OrdersTest is OrderFixture {
    function test_aFilledOrderIsAnOrdinaryOption() public {
        uint256 had = usd.balanceOf(buyer);
        uint256 free = desk.freeReserve();
        uint256 orderId = place(terms());
        assertEq(usd.balanceOf(buyer), had - 100e6);
        assertEq(desk.waiting(), 100e6);
        assertEq(desk.freeReserve(), free, "money in orders is not ours");

        drop();
        uint256 id = fill(orderId, good());
        OptionsDesk.Option memory o = desk.getOption(id);
        assertEq(o.buyer, buyer);
        assertEq(o.premium, 100e6);
        assertEq(desk.locked(), 500e6);
        assertEq(desk.waiting(), 0);
        assertEq(usd.balanceOf(buyer), had - 100e6, "paid once");
        assertEq(desk.freeReserve(), free - 400e6);
        assertTrue(desk.getOrder(orderId).closed);
        assertEq(desk.getOrder(orderId).filledAs, id + 1);

        expectFillRevert(orderId, good(), OptionsDesk.AlreadyClosed.selector);
        vm.prank(buyer);
        vm.expectRevert(OptionsDesk.AlreadyClosed.selector);
        desk.cancelOrder(orderId);
    }

    function test_onlyTermsAsGoodAsAskedFillAnOrder() public {
        uint256 orderId = place(terms());
        drop();
        OptionsDesk.Quote memory q = good();
        q.buyer = keeper;
        expectFillRevert(orderId, q, OptionsDesk.NotBuyer.selector);
        bytes4 bad = OptionsDesk.BadTerms.selector;
        q = good();
        q.isCall = false;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.marketId = 1;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.premium = 99e6;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.premium = 101e6;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.maxPayout = 499e6;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.expiry = block.timestamp + 2 days - 1;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.strike = 48_000e8 + 1;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.size = 0;
        expectFillRevert(orderId, q, bad);
        // Too little for the money: 48,000 + 100 / 0.0499 is above 50,000. At 0.05 it is exactly that.
        q = good();
        q.size = 0.0499e18;
        expectFillRevert(orderId, q, bad);
        q.size = 1;
        expectFillRevert(orderId, q, bad);
        q = good();
        q.size = 0.05e18;
        fill(orderId, q);
    }

    /// Anyone can get a quote for any buyer from the site. Those must not make an order buy before its time.
    function test_aQuoteForBuyingCannotFillAnOrderNorTheOtherWayRound() public {
        uint256 first = place(terms());
        uint256 second = place(terms());
        drop();
        OptionsDesk.Quote memory q = good();
        bytes memory sig = sign(q, QUOTER_KEY);
        vm.expectRevert(OptionsDesk.BadTerms.selector);
        vm.prank(keeper);
        desk.fillOrder(first, q, sig);
        q.forOrder = first + 1;
        sig = sign(q, QUOTER_KEY);
        vm.expectRevert(OptionsDesk.BadTerms.selector);
        desk.fillOrder(second, q, sig);
        vm.expectRevert(OptionsDesk.BadTerms.selector);
        vm.prank(buyer);
        desk.buy(q, sig);
        // Pretending the quote is for something else breaks its signature.
        q.forOrder = 0;
        vm.expectRevert(OptionsDesk.BadSignature.selector);
        vm.prank(buyer);
        desk.buy(q, sig);
        q.forOrder = first + 1;
        desk.fillOrder(first, q, sig);
    }

    function test_aPutNeedsABreakevenThatIsHighEnough() public {
        OptionsDesk.OrderTerms memory t = terms();
        t.isCall = false;
        t.trigger = 52_000e8;
        uint256 orderId = place(t);
        feed.push(52_000e8, block.timestamp);
        OptionsDesk.Quote memory q = quote(false);
        q.strike = 52_000e8 - 1;
        expectFillRevert(orderId, q, OptionsDesk.BadTerms.selector);
        q.strike = 52_000e8;
        q.size = 0.0499e18;
        expectFillRevert(orderId, q, OptionsDesk.BadTerms.selector);
        q.size = 0.05e18;
        fill(orderId, q);
    }

    function test_anUnsignedOrLateQuoteFillsNothing() public {
        uint256 orderId = place(terms());
        uint256 second = place(terms());
        drop();
        OptionsDesk.Quote memory q = good();
        q.forOrder = orderId + 1;
        bytes memory wrong = sign(q, 0xBAD);
        vm.expectRevert(OptionsDesk.BadSignature.selector);
        desk.fillOrder(orderId, q, wrong);
        fill(orderId, q);
        q = good();
        vm.warp(q.deadline + 1);
        expectFillRevert(second, q, OptionsDesk.QuoteExpired.selector);
    }

    function test_theBuyerCanAlwaysTakeTheMoneyBack() public {
        uint256 had = usd.balanceOf(buyer);
        uint256 orderId = place(terms());
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.NotBuyer.selector);
        desk.cancelOrder(orderId);

        vm.startPrank(owner);
        desk.setPaused(true);
        desk.setMarketOpen(0, false);
        desk.withdraw(owner, desk.freeReserve());
        vm.expectRevert(OptionsDesk.ReserveTooLow.selector);
        desk.withdraw(owner, 1);
        vm.stopPrank();
        assertEq(usd.balanceOf(address(desk)), 100e6);
        expectFillRevert(orderId, good(), OptionsDesk.BuyingPaused.selector);

        vm.prank(buyer);
        desk.cancelOrder(orderId);
        assertEq(usd.balanceOf(buyer), had);
        assertEq(desk.waiting(), 0);
        expectFillRevert(orderId, good(), OptionsDesk.AlreadyClosed.selector);
    }

    function test_anyoneCanReturnAnOrderThatRanOut() public {
        uint256 had = usd.balanceOf(buyer);
        uint256 orderId = place(terms());
        vm.warp(block.timestamp + 7 days);
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.NotBuyer.selector);
        desk.cancelOrder(orderId);
        vm.warp(block.timestamp + 1);
        drop();
        expectFillRevert(orderId, good(), OptionsDesk.AlreadyExpired.selector);
        vm.prank(keeper);
        desk.cancelOrder(orderId);
        assertEq(usd.balanceOf(buyer), had);
        assertEq(usd.balanceOf(keeper), 0);
    }

    function test_moneyTheTokenRefusesToReturnIsKept() public {
        uint256 orderId = place(terms());
        vm.mockCall(address(usd), abi.encodeCall(usd.transfer, (buyer, 100e6)), abi.encode(false));
        vm.prank(buyer);
        desk.cancelOrder(orderId);
        vm.clearMockedCalls();
        assertEq(desk.owed(buyer), 100e6);
        assertEq(desk.waiting(), 0);
        desk.claim(buyer);
        assertEq(desk.owed(buyer), 0);
    }

    function test_ordersCannotPayForEachOther() public {
        // The reserve is gone, and what waits in other orders must not stand in for it.
        for (uint256 i; i < 10; i++) {
            place(terms());
        }
        vm.startPrank(owner);
        desk.withdraw(owner, desk.freeReserve());
        vm.stopPrank();
        drop();
        expectFillRevert(0, good(), OptionsDesk.ReserveTooLow.selector);
        OptionsDesk.Quote memory q = good();
        bytes memory sig = sign(q, QUOTER_KEY);
        vm.prank(buyer);
        vm.expectRevert(OptionsDesk.ReserveTooLow.selector);
        desk.buy(q, sig);
    }

    function test_orderChecks() public {
        bytes4 bad = OptionsDesk.BadTerms.selector;
        OptionsDesk.OrderTerms memory t = terms();
        t.premium = 5e6 - 1;
        _refused(t, bad);
        t = terms();
        t.maxPayout = 99e6;
        _refused(t, bad);
        t = terms();
        t.goodUntil = uint40(block.timestamp + 1 hours - 1);
        _refused(t, bad);
        t = terms();
        t.goodUntil = uint40(block.timestamp + 31 days + 1);
        _refused(t, bad);
        t = terms();
        t.marketId = 1;
        _refused(t, OptionsDesk.MarketClosed.selector);
        vm.prank(owner);
        desk.setMarketOpen(0, false);
        _refused(terms(), OptionsDesk.MarketClosed.selector);
        vm.prank(owner);
        desk.setPaused(true);
        _refused(terms(), OptionsDesk.BuyingPaused.selector);
    }

    function _refused(OptionsDesk.OrderTerms memory t, bytes4 err) private {
        vm.expectRevert(err);
        place(t);
    }

    /// A quote fills an order exactly when its breakeven is one the buyer allowed.
    function testFuzz_breakevenHolds(bool isCall, uint256 worst, uint256 size, uint256 strike) public {
        strike = bound(strike, 1e8, 1e14);
        size = bound(size, 1e14, 1e22);
        worst = bound(worst, strike / 2, strike * 2);
        // Half of the time right at the edge.
        if (size % 2 == 0) {
            uint256 away = Math.mulDiv(100e6, 1e20, size, Math.Rounding.Ceil);
            if (isCall) worst = strike + away - (size / 2) % 2;
            else if (away < strike) worst = strike - away + (size / 2) % 2;
        }
        vm.assume(worst > 0 && worst <= type(uint96).max);
        feed.push(int256(strike), block.timestamp);
        OptionsDesk.OrderTerms memory t = terms();
        (t.isCall, t.worstBreakEven, t.trigger) = (isCall, uint96(worst), uint96(strike));
        uint256 orderId = place(t);
        OptionsDesk.Quote memory q = quote(isCall);
        (q.size, q.strike) = (size, strike);
        uint256 distance = isCall ? (worst > strike ? worst - strike : 0) : (strike > worst ? strike - worst : 0);
        if (size * distance < 100e6 * 1e20) {
            expectFillRevert(orderId, q, OptionsDesk.BadTerms.selector);
        } else {
            uint256 id = fill(orderId, q);
            assertGe(desk.payoutAt(id, worst), 100e6, "the breakeven pays the premium back");
        }
    }
}

contract ExitTest is OrderFixture {
    uint256 id;

    function setUp() public override {
        super.setUp();
        id = buy(quote(true));
    }

    function set(uint80 takeAt, uint80 stopAt, uint80 stopFloor) internal {
        vm.prank(buyer);
        desk.setExit(id, OptionsDesk.Exit(takeAt, stopAt, stopFloor));
    }

    function closeBy(address who, uint256 amount) internal {
        OptionsDesk.BuyBack memory b = offer(id, amount);
        b.forExit = who != buyer;
        bytes memory sig = signOffer(b, QUOTER_KEY);
        vm.prank(who);
        desk.cashOut(b, sig);
    }

    function refused(uint256 amount) internal {
        OptionsDesk.BuyBack memory b = offer(id, amount);
        b.forExit = true;
        bytes memory sig = signOffer(b, QUOTER_KEY);
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.NotBuyer.selector);
        desk.cashOut(b, sig);
    }

    function test_withoutAnExitOnlyTheBuyerCloses() public {
        refused(1);
        refused(100e6);
        refused(500e6);
    }

    function test_takesProfitForTheBuyer() public {
        set(200e6, 0, 0);
        refused(200e6 - 1);
        refused(1);
        uint256 had = usd.balanceOf(buyer);
        closeBy(keeper, 201e6);
        assertEq(usd.balanceOf(buyer), had + 201e6);
        assertEq(usd.balanceOf(keeper), 0);
        assertEq(desk.locked(), 0);
        vm.prank(buyer);
        vm.expectRevert(OptionsDesk.AlreadyClosed.selector);
        desk.setExit(id, OptionsDesk.Exit(0, 0, 0));
    }

    function test_stopsTheLossButNotBelowTheFloor() public {
        set(0, 50e6, 25e6);
        refused(50e6 + 1);
        refused(500e6);
        refused(25e6 - 1);
        uint256 had = usd.balanceOf(buyer);
        closeBy(keeper, 25e6);
        assertEq(usd.balanceOf(buyer), had + 25e6);
    }

    function test_theBuyerCanStillCloseAndTurnItOff() public {
        set(200e6, 50e6, 0);
        set(0, 0, 0);
        refused(200e6);
        refused(40e6);
        set(200e6, 50e6, 0);
        closeBy(buyer, 100e6);
    }

    function test_anExitStillNeedsAGoodSignature() public {
        set(200e6, 50e6, 0);
        OptionsDesk.BuyBack memory b = offer(id, 200e6);
        b.forExit = true;
        bytes memory sig = signOffer(b, 0xBAD);
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.BadSignature.selector);
        desk.cashOut(b, sig);
    }

    /// Anyone can get an offer for any option from the site. Those must not set off a stop for its buyer.
    function test_anOfferForTheBuyerCannotSetOffAnExit() public {
        set(200e6, 50e6, 0);
        OptionsDesk.BuyBack memory b = offer(id, 40e6);
        bytes memory sig = signOffer(b, QUOTER_KEY);
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.NotBuyer.selector);
        desk.cashOut(b, sig);
        b.forExit = true;
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.BadSignature.selector);
        desk.cashOut(b, sig);
    }

    function test_exitChecks() public {
        vm.prank(keeper);
        vm.expectRevert(OptionsDesk.NotBuyer.selector);
        desk.setExit(id, OptionsDesk.Exit(200e6, 0, 0));
        bytes4 bad = OptionsDesk.BadTerms.selector;
        vm.expectRevert(bad);
        set(500e6 + 1, 0, 0);
        vm.expectRevert(bad);
        set(200e6, 200e6, 0);
        vm.expectRevert(bad);
        set(0, 50e6, 50e6 + 1);
        vm.expectRevert(bad);
        set(0, 0, 1);
    }
}

/// The random walk of the desk, with orders and exits added.
contract OrderHandler is Handler {
    uint256[] public pending;

    function placeOne(uint256 premium, uint256 hours_) external {
        OptionsDesk.OrderTerms memory t = OptionsDesk.OrderTerms({
            marketId: 0,
            isCall: true,
            goodUntil: uint40(block.timestamp + bound(hours_, 1, 700) * 1 hours),
            minDuration: 1 hours,
            premium: uint96(bound(premium, 5e6, 500e6)),
            maxPayout: 1e6,
            worstBreakEven: type(uint96).max,
            trigger: type(uint96).max
        });
        t.maxPayout = t.premium * 5;
        vm.prank(buyer);
        pending.push(desk.placeOrder(t));
    }

    function fillOne(uint256 pick) external {
        if (pending.length == 0) return;
        pick = bound(pick, 0, pending.length - 1);
        OptionsDesk.Order memory o = desk.getOrder(pending[pick]);
        OptionsDesk.Quote memory q = quote(true);
        (, int256 spot,,,) = feed.latestRoundData();
        feed.push(spot, block.timestamp);
        (q.strike, q.premium, q.maxPayout) = (uint256(spot), o.terms.premium, o.terms.maxPayout);
        q.forOrder = pending[pick] + 1;
        try desk.fillOrder(pending[pick], q, sign(q, QUOTER_KEY)) returns (uint256 id) {
            open.push(id);
            _dropOrder(pick);
        } catch {}
    }

    function cancelOne(uint256 pick) external {
        if (pending.length == 0) return;
        pick = bound(pick, 0, pending.length - 1);
        vm.prank(buyer);
        desk.cancelOrder(pending[pick]);
        _dropOrder(pick);
    }

    function _dropOrder(uint256 pick) private {
        pending[pick] = pending[pending.length - 1];
        pending.pop();
    }

    function inOrders() external view returns (uint256 sum, uint256 waiting) {
        for (uint256 i; i < pending.length; i++) {
            sum += desk.getOrder(pending[i]).terms.premium;
        }
        return (sum, desk.waiting());
    }
}

contract OrderInvariants is Test {
    OrderHandler handler;

    function setUp() public {
        handler = new OrderHandler();
        handler.setUp();
        bytes4[] memory s = new bytes4[](9);
        s[0] = Handler.buyOne.selector;
        s[1] = Handler.settleOne.selector;
        s[2] = Handler.wait_.selector;
        s[3] = Handler.withdraw.selector;
        s[4] = Handler.deposit.selector;
        s[5] = Handler.cashOutOne.selector;
        s[6] = OrderHandler.placeOne.selector;
        s[7] = OrderHandler.fillOne.selector;
        s[8] = OrderHandler.cancelOne.selector;
        targetSelector(FuzzSelector(address(handler), s));
        targetContract(address(handler));
    }

    function invariant_optionsAndOrdersAreBothFullyBacked() public view {
        (uint256 owed, uint256 locked, uint256 balance) = handler.sums();
        (uint256 sum, uint256 waiting) = handler.inOrders();
        assertEq(owed, locked);
        assertEq(sum, waiting);
        assertGe(balance, locked + waiting);
    }
}
