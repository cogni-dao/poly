-- Poly 0108 (bug.5113; design: poly-storage-retention, "Autovacuum must keep pace with the deletes"): per-table autovacuum for the two lineage tables that retention deletes from.
-- The default autovacuum_vacuum_scale_factor 0.2 waits for 20% dead rows of a 167 GB table, so freed TOAST pages are not reused and the database grows while retention deletes. Scale factor 0 plus a fixed threshold runs autovacuum after a fixed number of dead tuples instead.
-- Metadata only: ALTER TABLE ... SET (storage parameter) takes a SHARE UPDATE EXCLUSIVE lock, rewrites nothing, and is safe to run again.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_algorithm_input_snapshots" SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 1000, toast.autovacuum_vacuum_scale_factor = 0, toast.autovacuum_vacuum_threshold = 100000);--> statement-breakpoint
ALTER TABLE "poly_position_gap_runs" SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 5000);
