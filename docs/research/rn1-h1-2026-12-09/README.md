# RN1 H1: seven-day public-chain role audit

Pre-registered on story.5032 revision 16 before RN1 outcomes: hypothesis maker majority (edge source: liquidity provision spread/incentives); majority taker falsifies. One trial, no fitted parameters. Fixed UTC interval [2026-12-02 20:00:00, 2026-12-09 20:00:00). This audit measures roles only. It does not establish simultaneous two-sided resting quotes, timing during games, or causal profit.

## Reproduce

`node docs/research/rn1-h1-2026-12-09/reduce.mjs`

No dependencies, credentials or network needed. Node 24 used. Raw pulls are losslessly packed in raw.ndjson.gz: each line preserves original raw filename, full request/response, endpoint, acquisition time, and original JSON SHA256. manifest.json pins all inputs, code, sources and results. Unpack with Node zlib if individual pages are wanted. To reacquire in a fresh copy, remove completion/coverage/bounds files and raw directory, recreate raw, and run collect.mjs then collect-matched.mjs with OPENSSL_CONF=/dev/null and optional PUBLIC_RPC_URL. Do not rerun research with a new window without another pre-registration.

## Coverage and definitions

- Polygon chain, RN1 0x2005d16a84ceefa912d4e380cd32e7ff827875ea.
- Inclusive blocks 98,357,411–98,760,596 (403,186 blocks). Boundary timestamps: block 98,357,410 = Dec 2 19:59:59; 98,357,411 = Dec 2 20:00:01; 98,760,596 = Dec 9 19:59:59; 98,760,597 = Dec 9 20:00:00 UTC. Full boundary block receipts in bounds.json and raw archive.
- CTF 0xE111180000d2663C0091e4f400237545B87B996B, NegRisk 0xe2222d279d744050d28e00520010520000310F59, ExchangeV3 0xe3333700cA9d93003F00f0F71f8515005F6c00Aa. Independently checked against official contracts documentation; source snapshots and immutable source commits under sources/.
- 246 successful OrderFilled queries (three exchanges × two RN1 indexed slots × 41 contiguous intervals), plus 123 OrdersMatched queries (three exchanges × RN1 active-order maker slot × 41). Coverage validator rejects gaps, overlaps, malformed pages, removed logs, out-of-bound blocks, conflicting duplicates, invalid ABI, or unpaired taker aggregate. No query reached 10,000 logs. No provider error in these 369 log pages.
- OrderFilled topic0 0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee; ABI in ITrading.sol. OrdersMatched topic0 0x174b3811690657c217184f89418266767c87e4805d09680c39fc9c031c0cab7c. Layout independently read in both official exchange implementations.
- A wallet's order owner is called `maker` in the ABI even when the order takes liquidity. Resting maker events put actual active-order owner in `taker`. Active-order aggregate puts the exchange in `taker`, and is immediately followed by matching OrdersMatched. Reducer confirms same order hash, transaction, emitter, adjacent log index, and all four quantity words. All 4,264 active aggregates match; no extra OrdersMatched.
- Primary count unit: wallet-owned OrderFilled execution events (resting partial fills; active matched orders count once per aggregate). Dedup key txHash/logIndex. 59,345 unique raw OrderFilled logs, zero duplicates; 8,214 counterparty legs excluded from primary denominator and notional to avoid counting RN1 active trades twice. 51,131 wallet executions remain, exceeding the 1,000-fill requirement. Sensitivity treating each counterparty leg as a taker match: maker 46,867 / (46,867 + 8,214) = 85.0874%.
- Self/both slots RN1 = 0; transactions with RN1 in both economic roles = 0; unsupported events = 0. These are observed zeros; absent coverage is never zero.
- Notional = makerAmountFilled for side BUY(0), takerAmountFilled for SELL(1), summed using BigInt. Unit is six-decimal pUSD collateral; the requested USDC share is only a dollar-collateral proxy, **not verified USDC transfers**. No fee/rebate adjustment, no profitability inference. Counterparty-leg amounts can refer to complementary tokens and are not substituted for RN1's aggregate collateral.

## Results

| exchange | maker executions | taker executions | maker collateral pUSD | taker collateral pUSD |
|---|---:|---:|---:|---:|
| CTF | 25,293 | 2,640 | 4,252,755.178557 | 466,750.750710 |
| NegRisk | 8,872 | 73 | 2,435,797.002183 | 16,536.945730 |
| V3 | 12,702 | 1,551 | 2,382,977.088238 | 711,273.403313 |
| Total | 46,867 | 4,264 | 9,071,529.268978 | 1,194,561.099753 |

Count denominator 51,131: maker 91.660636%, taker 8.339364%. Collateral denominator 10,266,090.368731 pUSD: maker 88.364011%, taker 11.635989%. Count and collateral agree: **maker-majority supported descriptively**, majority-taker falsifier not met. Does not establish every element of the broader H1 sentence about two-sided quotes during games.

## Limits and provenance

Public RPC successful bounded log responses establish query coverage; no independent index or receipt-by-receipt completeness audit. Public Tenderly endpoint supplied frozen logs. Public OnFinality supplied block height but rate-limited its block lookup; 1RPC independently returned same anchor block/hash/time. Earlier publicnode/dRPC/polygon-rpc TLS failures are endpoint availability failures, not evidence of no trades. No authentication was used on public requests; hub credentials were used only on Poly hub.

Guides: poly-architect; poly-copy-data-sources; polymarket-protocol-v2; knowledge-contribution-flow; quant-proof-checklist and polymarket-edge-canon in pending contrib-poly-local-canonical-cognition-2304f8da at t8r2eohs6sq50nb9b7ov8b1tom38mgq0. Named poly-rn1-exchange-mix unavailable (404); replaced by official contract docs and Solidity sources. Prior accounting artifact wia-52ace291 does not establish mechanism. Existing story umbrella lease preserved. H2/H3 not run. No app, trading, money, wallet/private, copy-rule or live config changes. One finding inbox only; independent review pending; no inbox merge/self-review.
