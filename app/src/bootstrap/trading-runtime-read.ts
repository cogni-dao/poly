// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Read-only runtime composition. Does not initialize the application container. */
import { getServiceReadDb } from "@/adapters/server/db/drizzle.service-read-client";
import { createSavedSnapshotReader } from "@/adapters/server/trading-runtime/snapshot-reader";
import { createRuntimeSnapshotService } from "@/features/trading-runtime";
export function resolveRuntimeSnapshotReader(
	environment: string,
	buildSha: string,
) {
	return createRuntimeSnapshotService({
		reader: createSavedSnapshotReader(getServiceReadDb()),
		environment,
		buildSha,
		now: Date.now,
	});
}
