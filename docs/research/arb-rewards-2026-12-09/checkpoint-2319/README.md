# POL-125 continuation checkpoint

Incomplete executed-fill proxy collection, not a profit result. Target Polygon blocks [98357411,98760597), UTC [2026-12-02T20:00:00Z,2026-12-09T20:00:00Z).

210 contiguous successful pages contain 2,839,519 all-category raw logs. E111 and E222 cover the full target. E333 exclusive frontier is 98368661. HTTP 429 ended this run. Resume at first uncovered block; do not recollect rewards.

checkpoint-2308 contains 274 RPC bodies and seven Gamma pages. This delta adds 109 public response bodies (100 RPC and nine CLOB rewards), including unsuccessful requests, in 11 gzip NDJSON parts. Each line stores exact original bytes as {file,base64}. Verify compressed SHA256 and original SHA256 from the corresponding manifest. Both manifests are required; delta queries and coverage supersede earlier query/coverage indexes.

Two oversized base checkpoint files use storageChunks: concatenate chunks in listed order to recover the original gzip and verify its full hash. restore-checkpoint.mjs understands storageChunks. Locally all raw files are also retained as verified .json.gz; extract-candidates.mjs accepts either form. collect-resume.mjs assigns query IDs above the maximum existing ID.

Do not infer arb count, net USD/day, capital capture, window duration or L50 from this checkpoint. Receipt OrdersMatched and self-match validation, complete E333 scan, FIFO reduction, finding/index inbox and independent CTO-routed Reviewer gate remain pending. Rewards evidence remains at fab6c9e589522f50505cbe06086fad572c045496.

Publication is partial: last confirmed commit b260cb2d95d93b87a37edd74601a2cb3ab751a64, base checkpoint transport chunk chain-013 part1. A subsequent GitHub PUT returned 403; no complete manifest publication is claimed. Primary API quota read afterwards had 4922/5000 remaining. Resume saved publication receipts after cooldown; first inspect any continued 403 response, never alter access policy.
