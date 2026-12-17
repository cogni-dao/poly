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
The database uses selected migrations and ledger tables from snapshot 0129.
This isolates handover behavior. It does not validate the packaged migrator,
container startup, a live game, real CLOB reconciliation, or deployment.

- `defaults` uses production election and heartbeat intervals and the container's
  7.5 second drain. It measures the gap from the last durable decision in each
  process to the first in its successor, then changes the book and checks prices.
- `clean` runs the same scenario with short election intervals.
- `partial` injects one cumulative two-share fill and verifies a single ledger
  contribution after each takeover.
- `interrupted` exits during a risk read and requires UNCONFIRMED with no
  observer, dispatch or placement.
- `unknown` uses synthetic live-mode rows to test missing venue IDs across
  pending, transport error and unproven cancellation. The unrelated market
  must stay quoted and the full reservation must remain.
- `blocked` tests lock deadlines and recovery with a saturated one-slot pool.

Only `defaults` measures production timer behavior. Each scenario reports UTC
time, source SHA, script digests and JSON events. A nonzero exit means failure.
