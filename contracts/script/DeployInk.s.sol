// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Challenges} from "../src/Challenges.sol";
import {INadoEndpoint, NadoFeed} from "../src/NadoFeed.sol";
import {OptionsDesk} from "../src/OptionsDesk.sol";
import {IPriceFeed} from "../src/PriceRounds.sol";

/// Ink mainnet, real money. The reserve starts empty.
/// Markets are added in the order server/src/config.ts lists them, without the retired ones.
/// OWNER_KEY deploys and keeps control, and never goes on the server. The server holds the other two:
/// OPERATOR_ADDRESS pays network fees and QUOTER_ADDRESS signs prices.
contract DeployInk is Script {
    /// USDT0, the dollar Nado uses.
    IERC20 constant USD = IERC20(0x0200C29006150606B650577BBE7B6248F58470c1);
    INadoEndpoint constant NADO = INadoEndpoint(0x05ec92D78ED421f3D3Ada77FFdE167106565974E);
    /// Chainlink's word on whether the network itself is up.
    IPriceFeed constant SEQUENCER = IPriceFeed(0xFB6acA74A4069b69C4383e8BE8f7D34e4aFeC3Fb);

    function run() external {
        require(block.chainid == 57073, "Ink only");
        string[23] memory names = [
            "BTC", "ETH", "SOL", "HYPE", "GOLD", "SPY", "QQQ", "NVDA", "TSLA", "AAPL", "GOOGL", "META",
            "AMZN", "MSFT", "AMD", "ZEC", "LIT", "VVV", "ANT", "MU", "SPCX", "SNDK", "AVGO"
        ];
        uint8[23] memory products = [
            2, 4, 8, 16, 28, 100, 98, 112, 114, 102, 106, 108,
            104, 110, 126, 18, 36, 124, 192, 136, 140, 138, 128
        ];
        uint256 key = vm.envUint("OWNER_KEY");
        address owner = vm.addr(key);
        address operator = vm.envAddress("OPERATOR_ADDRESS");
        address quoter = vm.envAddress("QUOTER_ADDRESS");
        uint256 fees = vm.envUint("OPERATOR_FEES_WEI");
        require(owner != operator && owner != quoter && operator != quoter, "three different wallets");

        vm.startBroadcast(key);
        OptionsDesk desk = new OptionsDesk(
            USD,
            owner,
            quoter,
            SEQUENCER,
            OptionsDesk.Limits({
                minDuration: 1 hours,
                maxDuration: 12 days,
                strikeToleranceBps: 200,
                maxPayoutMultiple: 6,
                maxPayoutPerOption: 250e6,
                maxLockedPerMarket: 1_000e6,
                maxDailyRisk: 1_000e6,
                maxDailyBuyBackLoss: 250e6
            })
        );
        Challenges bets = new Challenges(USD, owner, SEQUENCER, 1e6, 100e6, 0);
        for (uint256 i; i < names.length; i++) {
            NadoFeed feed = new NadoFeed(NADO, products[i], string.concat(names[i], " / USD (Nado)"));
            // An unchanged price is copied again after 20 minutes, see NadoFeed.REFRESH, so an older final price
            // means that Nado or the server has stopped. Sales may use one up to two hours old, because the server
            // copies calm markets once an hour, and every sale needs a price it has just signed.
            desk.addMarket(feed, 30 minutes, 2 hours, (i >= 4 && i < 15) || i >= 18);
            bets.addMarket(feed, 30 minutes);
        }
        payable(operator).transfer(fees);
        vm.stopBroadcast();
        console.log("DESK_ADDRESS=%s", address(desk));
        console.log("CHALLENGES_ADDRESS=%s", address(bets));
    }
}
