// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** One tenant snapshot for the visible schedule page and its three filter counts. */
import { type Database, withTenantScope } from "@cogni/db-client";
import { type UserId, userActor } from "@cogni/ids";
import { sql } from "drizzle-orm";

export function readScheduleOverview(
	db: Database,
	owner: UserId,
	page: { filter: "all" | "active" | "paused"; limit: number; offset: number },
): Promise<unknown> {
	const predicate =
		page.filter === "all"
			? sql`true`
			: sql`enabled = ${page.filter === "active"}`;
	return withTenantScope(db, userActor(owner), async (tx) => {
		const [row] = await tx.execute<{ overview: unknown }>(sql`
			SELECT jsonb_build_object(
				'counts', jsonb_build_object(
					'all', count(*),
					'active', count(*) FILTER (WHERE enabled),
					'paused', count(*) FILTER (WHERE NOT enabled)
				),
				'schedules', COALESCE((
					SELECT jsonb_agg(projected.item ORDER BY projected.created_at DESC, projected.id DESC)
					FROM (
						SELECT created_at, id, jsonb_build_object(
							'id', id, 'graphId', graph_id, 'enabled', enabled,
							'model', coalesce(input #>> '{modelRef,modelId}',input ->> 'model'),
							'prompt', left(input #>> '{messages,0,content}', 51),
							'cron', cron, 'timezone', timezone
						) AS item
						FROM schedules
						WHERE owner_user_id = ${owner} AND ${predicate}
						ORDER BY created_at DESC, id DESC
						LIMIT ${page.limit} OFFSET ${page.offset}
					) AS projected
				), '[]'::jsonb)
			) AS overview
			FROM schedules WHERE owner_user_id = ${owner}
		`);
		return row?.overview;
	});
}
