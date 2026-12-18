-- agent_roles account-aware live index: the EXPAND step of two (task.1791071154, @cogni-dao/agent-grants 0.15.0).
-- One principal may then hold one scope on several accounts: one live row per (principal, scope, account).
-- The old (principal, scope) index `agent_roles_live_unique` STAYS. Green migrates while blue still serves the previous build, whose
-- agent-grants 0.11.1 writers name it as their ON CONFLICT target; dropping it now would fail their grant writes. The 0.15.0 writers say a bare
-- `ON CONFLICT DO NOTHING`, so with both indexes a second account still answers `created: false`, never an error.
-- The CONTRACT step (a later release, after no pod of the previous build runs) drops `agent_roles_live_unique`. The drizzle snapshot already
-- shows the final shape (the package factory declares only the new index); that release adds the DROP by hand.
-- No dedupe is needed: the old index already allows at most one live row per (principal, scope), so no two live rows share an account.
CREATE UNIQUE INDEX IF NOT EXISTS "agent_roles_live_account_unique" ON "agent_roles" USING btree ("principal_user_id","scope",coalesce("account_id", '')) WHERE "agent_roles"."revoked_at" IS NULL;
