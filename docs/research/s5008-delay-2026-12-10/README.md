# spike.5008 delay-survival screen, frozen 2026-12-10

Question: which top wallets keep their edge when we copy every BUY 60 s late, pay the ask and the 1.48% fee, hold to settlement, at 980 USD peak capital?
Pre-registered on spike.5008 before any outcome was read (pass = >= 30 settled markets, >= 80% within 10% of the target's return, positive P&L after fees).

Method: `delay_test.py` is story.5035's script (bundle e0a45cf6, st-johns) with one change: MAXC 200 -> 100000, so every settled market of the wallet in the window counts (no capped sample). Window pinned at NOW = 1796857247 (2026-12-10 01:00Z), markets whose first target fill is >= NOW - 7 d and that settle by NOW - 1 h.
Candidates: `/v2/leaderboard` timePeriod MONTH and WEEK, orderBy PNL, 50 each, union, volume >= 100k USD (23 wallets) plus RN1 as control. The curve pre-screen was dropped before any outcome was read (see spike.5008): lifetime cumulative-P&L drawdown eliminated every wallet.

Run: `cat data/delay/wallets.txt | xargs -L 1 sh -c 'python3 -I delay_test.py $0 $1'` then `python3 -I /tmp/show.py .` (table in `out/delay-table.txt`).
Raw per-wallet pulls (703 MB) are not committed; `manifest.json` pins their sha256. `out/delay/<wallet>.json` holds every number.

Result table: `out/delay-table.txt`. One week, one trial per wallet; a second, out-of-sample week is required before any wallet is a target.
