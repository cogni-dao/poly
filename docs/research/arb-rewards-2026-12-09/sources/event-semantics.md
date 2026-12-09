# Upstream source audit, not transaction validation

The frozen source provenance is in provenance.json. CTF source: [Polymarket/ctf-exchange-v2 at ccc0596](https://github.com/Polymarket/ctf-exchange-v2/tree/ccc0596074f4dfd62c944fbca4de252893b82b4b/src/exchange). V3 source: [Exchange.sol at 741f8bb](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/src/exchange/Exchange.sol).

| Source observation | Research implication | Remaining validation |
|---|---|---|
| CTF Events.sol `_emitTakerFilledEvents` emits aggregate OrderFilled followed by OrdersMatched. Trading.sol sets aggregate `maker` to the economic taker and `taker` to the exchange. | Select aggregate candidates using topic3 equal to the emitting exchange; economic taker is topic2. Do not add maker component logs to the aggregate. | Match actual receipt OrdersMatched fields and log sequence. |
| V3 Exchange.sol `_emitTakerEvents` calls `_emitOrderFilled(takerHash,address(this),takerOrder,...)`, then emits OrdersMatched with the taker order maker. | Same candidate interpretation for this upstream ABI. | Verify receipt fields, deployment/implementation provenance and exact token identities. |
| CTF Trading.sol `_settleTakerOrder` transfers BUY proceeds, then calls `_chargeFee(maker,feeAmount)`; SELL fees are deducted from proceeds. | BUY taker collateral cost includes the aggregate taker fee in addition to making amount. Maker fees must not be added again. | Verify collateral denomination and receipt accounting; no market-rate or zero-fee assumption. |
| V3 `_executeBatchBuyMatch` pulls `takerFillAmount+takerFee`; complementary BUY settlement transfers fees separately; aggregate event carries `ctx.takerFee`. | Upstream BUY accounting also treats taker fee as an additional collateral cost. | Verify the actual execution path and corresponding receipt. |

These code observations do not prove self-match exclusion, historical implementation identity, redemption, wallet profit, or capturable arbitrage. No real FIFO profit result has been evaluated. Complete the scan and validate self-matches before using the registered matcher for a final result.
