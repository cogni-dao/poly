-- agent_roles live index: the CONTRACT step of two (task.1791071154). 0128 added `agent_roles_live_account_unique` (principal, scope, account) and
-- the agent-grants 0.15.0 writers moved to a bare `ON CONFLICT DO NOTHING`. Ship this only after production serves 0128's build and no pod of the
-- build before it runs: an agent-grants 0.11.1 writer names this index as its ON CONFLICT target and would fail once it is gone.
-- From here one principal may hold one scope on several accounts. Rollback floor: a build on agent-grants 0.14.0 or later.
DROP INDEX IF EXISTS "agent_roles_live_unique";
