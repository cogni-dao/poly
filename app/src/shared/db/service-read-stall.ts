// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/db/service-read-stall`
 * Purpose: The `service_read_stalled` error and the read-timeout signal that
 *   feed the service-read watchdog (bug.5200), shared by the read handle in
 *   adapters and the bounded readers in features.
 * Scope: Pure helpers. No IO, no driver import.
 * Invariants:
 *   - STALLED_IS_DISTINCT: a stalled read fails with code AND message
 *     `service_read_stalled`, never with a 57014 look-alike.
 *   - TIMEOUT_SIGNAL_IS_OPTIONAL: `noteServiceReadTimeout` is a no-op on any db
 *     that is not the service-read handle (tests, other pools).
 * Side-effects: none
 * Links: work/items/bug.5200, hub atom poly-runtime-budgets
 * @public
 */

export const SERVICE_READ_STALLED = "service_read_stalled" as const;

/** The handle exposes its watchdog's timeout sink under this process-wide key. */
export const SERVICE_READ_TIMEOUT_SINK = Symbol.for(
	"cogni.poly.service-read.timeout-sink",
);

export type ServiceReadStalledError = Error & {
	code: typeof SERVICE_READ_STALLED;
};

export function serviceReadStalledError(): ServiceReadStalledError {
	const err = new Error(SERVICE_READ_STALLED) as ServiceReadStalledError;
	err.name = "ServiceReadStalledError";
	err.code = SERVICE_READ_STALLED;
	return err;
}

/** True for a stalled read, also when a driver or ORM wrapped it as `cause`. */
export function isServiceReadStalled(err: unknown): boolean {
	let current: unknown = err;
	for (let depth = 0; depth < 4 && current; depth++) {
		if (typeof current !== "object") return false;
		const record = current as { code?: unknown; message?: unknown };
		if (
			record.code === SERVICE_READ_STALLED ||
			record.message === SERVICE_READ_STALLED
		)
			return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * A bounded reader's own deadline expired on `db`. Feeds the service-read
 * watchdog when `db` is the read handle; ignored otherwise.
 */
export function noteServiceReadTimeout(db: unknown): void {
	if (!db || (typeof db !== "object" && typeof db !== "function")) return;
	const sink = (db as Record<symbol, unknown>)[SERVICE_READ_TIMEOUT_SINK];
	if (typeof sink === "function") (sink as () => void)();
}
