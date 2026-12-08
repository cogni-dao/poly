// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Poly migration entry point: online index preflight before the unchanged shared migrator. */
// biome-ignore-all lint/style/noProcessEnv: migration entry point
import postgres from "postgres";
import { prepareHydrationIndexes } from "./poly-hydration-indexes.mjs";

const folder = process.argv[2];
if (!folder || !process.env.DATABASE_URL)
	throw new Error("migration folder and DATABASE_URL required");
const limits = JSON.parse(process.env.POLY_HYDRATION_MIGRATION_LIMITS ?? "{}");
// Optional budgets may only shorten the hard ceilings enforced by the helper.
const pool = postgres(process.env.DATABASE_URL, {
	max: 1,
	connection: { application_name: "poly-hydration-migrate" },
});
const client = await pool.reserve();
try {
	await prepareHydrationIndexes(client, folder, limits);
} finally {
	client.release();
	await pool.end({ timeout: 5 });
}
await import("./migrate-core.mjs");
