# Maker handover replay

Run `bash scripts/e2e/maker-handover/run.sh all` from a clean checkout with
workspace dependencies, Node 22, Python 3, PostgreSQL tools and shasum on PATH.
Run without arguments for the production timer case alone. Each run creates
a private cluster under .context/tmp with no TCP listener. Workers inherit only
PATH and NODE_ENV. No account, external venue, or running app is needed.

The workers start the real elector and control runtime with a seeded pregame
witness, synthetic feed, fake venue, and real ledger, writer, lane and quote job.
They wait for a competing process to observe the occupied lock before draining.
The retiring process then attempts stale writes against its successor.
The database uses selected migrations and ledger tables from snapshot 0130.
This isolates handover behavior. It does not validate the packaged migrator,
container startup, a live game, real CLOB reconciliation, or deployment.

- `defaults` uses production election and heartbeat intervals and the container's
  7.5 second drain. It measures the gap from the last durable decision in each
  process to the first in its successor, then changes the book and checks prices.
- `clean` runs the same scenario with short election intervals.
- `crash` exits the first writer without a drain after a committed risk check.
  A second active market has a committed release intent and a locked snapshot.
  Both successors must refuse that market and adopt the original two orders.
  A third market loses readiness while the write is blocked. Its pregame
  permission cannot transfer after a crash. An unrelated valid witness survives.
- `cancel-timeout` loses a writer with a rejected-market cancellation outstanding
  beyond five seconds. Its successor must leave both orders for stop recovery.
- `pre-dispatch` loses a writer after committing active but before sending any
  order. The successor cannot create the first order after the entry deadline.
- `partial` injects one cumulative two-share fill and verifies a single ledger
  contribution after each takeover.
- `terminal-resting` starts with a stored cancellation and newer resting evidence.
  Both successors must recheck the same venue IDs and adopt them without cancellation.
- `interrupted` exits during a risk read and requires UNCONFIRMED with no
  observer, dispatch or placement.
- `unknown` uses synthetic live-mode rows to test missing venue IDs across
  pending, transport error and unproven cancellation. The unrelated market
  must stay quoted and the full reservation must remain.
- `blocked` tests lock deadlines and recovery with a saturated one-slot pool.

Only `defaults` measures production timer behavior. Each scenario reports UTC
time, source SHA, script digests and JSON events. A nonzero exit means failure.

The first default handover waits for a successful leader heartbeat with the
successor in standby. The second stops immediately after the standby probe.
An unchanged plan emits no extra decision. The decision gap includes time
while the old leader remains healthy. Use the release and acquisition events
to distinguish that interval from time without an elected leader.

- `delayed-token` and `delayed-ledger` pause the middle process in warm
  validation or cleanup. Its drain must wait, the resumed operation must have
  no venue effects, and the final leader must adopt the original IDs.
- `risk-begin` and `risk-finish` drive three lane ticks with failed risk marker
  writes while control reads remain healthy. Both resting orders must be
  canceled on the third failure. The unfinished marker survives until recovery.
- `slots` starts the armed game during another market's token read. With one
  observation slot, the active feed must remain the only one.
- `accounting` reserves matched shares pending accounting, subtracts accepted
  quantities, rejects contradictory markers and checks release on settlement.
- `delayed-receipt` fails the second warm venue read after retirement starts.
  Neither the previously adopted order nor the unverified order may be canceled.
- `pending-off` stops a recovering market while its first receipt awaits
  accounting. Both orders must be withdrawn and matched exposure retained.
- `accounting` also rejects oversized evidence and 2,049 pending groups.
- `warm-risk` advances the lane clock by one minute while a second market
  waits for its tokens. A loss breach must withdraw both existing orders
  before that read resumes, then prevent the second job from starting.
- `failed-gamma` keeps a cached live game while the newest Gamma read
  fails. The lane must reject the warm session and request orphan cleanup.
  The `unknown` case also checks that a 257-row lookup refuses admission
  without losing any of the unresolved exposure.
