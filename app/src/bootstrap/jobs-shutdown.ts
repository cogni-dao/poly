// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { processSingleton } from "@/shared/util/process-singleton";

// Next's standalone server calls process.exit after its own close hooks.
// Node does not await async signal listeners. Register the bounded elector
// drain once with Next's waitUntil via after(), in the first readiness request.
// Instrumentation and the route may be separate Next module graphs.
function shutdown() {
	return processSingleton("poly.jobs.shutdown", () => ({
		completion: null as Promise<void> | null,
		detach: null as (() => void) | null,
		registered: false,
	}));
}

export function installJobShutdown(stop: () => Promise<void>): void {
	const state = shutdown();
	state.detach?.();
	state.registered = false;
	state.completion = new Promise<void>((resolve) => {
		const onSignal = () => {
			state.detach?.();
			// The elector logs failures and leaves unconfirmed writers fenced.
			void stop().then(resolve, () => resolve());
		};
		state.detach = () => {
			process.off("SIGTERM", onSignal);
			process.off("SIGINT", onSignal);
			state.detach = null;
		};
		process.on("SIGTERM", onSignal);
		process.on("SIGINT", onSignal);
	});
}

/** Container reset disposes its own listeners before the next test boot. */
export function resetJobShutdown(): void {
	const state = shutdown();
	state.detach?.();
	state.completion = null;
	state.registered = false;
}

export function awaitJobsOnServerClose(
	after: (work: Promise<void>) => void,
): void {
	const state = shutdown();
	if (state.registered || !state.completion) return;
	after(state.completion);
	state.registered = true;
}
