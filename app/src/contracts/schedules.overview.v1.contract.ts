// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Poly schedule list projection. Never send complete graph inputs to this view. */
import { z } from "zod";

export const overviewQuery = z.object({
	filter: z.enum(["all", "active", "paused"]),
	offset: z.coerce.number().int().min(0).max(2147483647),
	limit: z.coerce.number().int().min(1).max(20),
});
export type OverviewQuery = z.infer<typeof overviewQuery>;
const count = z.number().int().nonnegative();
export const overviewPage = z.object({
	counts: z.object({ all: count, active: count, paused: count }),
	schedules: z
		.array(
			z.object({
				id: z.string().uuid(),
				graphId: z.string(),
				enabled: z.boolean(),
				model: z.string().nullable(),
				prompt: z.string().nullable(),
				cron: z.string(),
				timezone: z.string(),
			}),
		)
		.max(20),
});
