-- Poly 0134 (task.1791071201; design: poly-storage-retention, "Autovacuum must keep pace with the deletes"): per-table autovacuum for poly_copy_trade_decisions, whose maker skipped rows the retention job will delete (dry-run first).
-- The default autovacuum_vacuum_scale_factor 0.2 waits for 20% dead rows, so freed pages are reused late. Scale factor 0 plus a fixed threshold runs autovacuum after a fixed number of dead tuples; the TOAST relation (the intent jsonb) gets its own threshold.
-- Metadata only: ALTER TABLE ... SET (storage parameter) takes a SHARE UPDATE EXCLUSIVE lock, rewrites nothing, and is safe to run again.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_copy_trade_decisions" SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 5000, toast.autovacuum_vacuum_scale_factor = 0, toast.autovacuum_vacuum_threshold = 20000);
