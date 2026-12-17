// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Read-only runtime composition. Does not initialize the application container. */
import { getServiceReadDb } from "@/adapters/server/db/drizzle.service-read-client";
import { createSavedSnapshotReader } from "@/adapters/server/trading-runtime/snapshot-reader";
import {
	createRuntimeSnapshotService,
	RuntimeReadError,
} from "@/features/trading-runtime";
export function resolveRuntimeSnapshotReader(
	environment: string,
	buildSha: string,
	fixtureAdmission?: { accountId: string; ownerId: string },
) {
	let db: ReturnType<typeof getServiceReadDb>;
	try {
		db = getServiceReadDb();
	} catch {
		throw new RuntimeReadError("runtime_reader_initialization_failed");
	}
	return createRuntimeSnapshotService({
		reader: createSavedSnapshotReader(db, fixtureAdmission),
		environment,
		buildSha,
		now: Date.now,
	});
}
