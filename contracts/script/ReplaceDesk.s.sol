// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {OptionsDesk} from "../src/OptionsDesk.sol";
import {IPriceFeed} from "../src/PriceRounds.sol";

/// Ink mainnet, real money. Puts a new options contract in the place of one that is empty, with the same markets,
/// price feeds, limits and quoter. The contract for bets between people stays as it is.
/// OWNER_KEY has to be the owner of the old one, and becomes the owner of the new one.
contract ReplaceDesk is Script {
    function run() external {
        require(block.chainid == 57073, "Ink only");
        OptionsDesk old = OptionsDesk(vm.envAddress("DESK_ADDRESS"));
        uint256 key = vm.envUint("OWNER_KEY");
        require(old.owner() == vm.addr(key), "not the owner's key");
        require(old.locked() == 0 && old.owedTotal() == 0, "the old contract still owes money");
        // Anyone can send a few cents there. The smallest order is five dollars, so nobody's money can be in it.
        require(old.usd().balanceOf(address(old)) < 1e6, "take the reserve out first, and wait for open orders to end");

        vm.startBroadcast(key);
        OptionsDesk desk = new OptionsDesk(old.usd(), vm.addr(key), old.quoter(), old.sequencer(), _limits(old));
        // First, so that a run that stops halfway leaves nothing open for sale.
        desk.setPaused(true);
        uint256 count = old.marketCount();
        for (uint256 i; i < count; i++) {
            (IPriceFeed feed, uint32 maxPriceAge, uint32 maxSaleAge, bool marketHours, bool open) = old.markets(i);
            desk.addMarket(feed, maxPriceAge, maxSaleAge, marketHours);
            if (!open) desk.setMarketOpen(i, false);
        }
        // The old one takes no more orders: nobody would look after them.
        if (!old.paused()) {
            old.setPaused(true);
            desk.setPaused(false);
        }
        vm.stopBroadcast();
        console.log("DESK_ADDRESS=%s", address(desk));
    }

    function _limits(OptionsDesk old) private view returns (OptionsDesk.Limits memory l) {
        (
            l.minDuration,
            l.maxDuration,
            l.strikeToleranceBps,
            l.maxPayoutMultiple,
            l.maxPayoutPerOption,
            l.maxLockedPerMarket,
            l.maxDailyRisk,
            l.maxDailyBuyBackLoss
        ) = old.limits();
    }
}
