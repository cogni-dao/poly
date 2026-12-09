# POL-125 scan checkpoint, 2026-12-09 23:08 UTC

Incomplete collection. No arbitrage profit outcome evaluated. Reward evidence remains at fab6c9e589522f50505cbe06086fad572c045496.

Target Polygon blocks [98357411,98760597), UTC [2026-12-02T20:00:00Z,2026-12-09T20:00:00Z). 141 successful query pages, 1890255 raw OrderFilled logs across all categories (not an NBA/CS2 arbitrage count). Frontiers, exclusive: {"0xe111180000d2663c0091e4f400237545b87b996b":98760597,"0xe2222d279d744050d28e00520010520000310f59":98362411,"0xe3333700ca9d93003f00f0f71f8515005f6c00aa":98357411}. E111 covers all seven days; E222 first 5000 blocks only; E333 not started. HTTP 429 stopped collection.

Initial unfiltered queries and later indexed taker-aggregate queries are both retained. Mixed query scopes are recorded in coverage. Only events whose topic 3 is their emitting exchange are candidate taker aggregates; do not sum maker-leg and aggregate logs. Resume bug repaired: validate contiguous coverage and start at first uncovered block, rather than repeating parent ranges. Honor valid server range hints. Canonical source and fee units are in sources/Events.sol, Trading.sol, ExchangeV3.sol and provenance.json. Taker BUY fee is additional collateral, not maker fee or a deduction already applied to purchased shares. Before final results, validate OrdersMatched and self-match behavior for candidate fills.

Gamma terminal pages: 228 NBA and 395 CS2 events; 23,371 distinct binary conditions and 46,742 tokens after future-created/expired-market filters. Current taxonomy, including futures/props, not a point-in-time historical classification. end_date_min filter excludes missing-event-end-date cases. Map exact identities only.

Restore exact raw bytes with node restore-checkpoint.mjs; verify without writing with --verify-only. Run node map-universe.mjs, then node extract-candidates.mjs. Extraction marks incomplete coverage and does not calculate profit. FIFO implementation is not applied to real outcomes yet; node verify-fifo.mjs passed synthetic 60/61-second, fee-erased edge, partial quantity, no-reuse and condition-isolation cases. Do not use candidates.json from a partial run as full-window output.

The manifest covers 274 frozen RPC response bodies plus all seven Gamma pages; query bodies/bounds/times and full SHA256 are included. Gamma gzip files restore decoded HTTP bodies; chain parts are gzip NDJSON with {file,base64}. Knowledge finding, index refinement and independent CTO-routed Reviewer gate remain pending.
