// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Authenticated native read transport. Endpoint is validated by process config. */
import type { RuntimeEnvironment } from "@cogni/poly-trading-runtime";
export function createRuntimeReadClient(config: {
	origin: string;
	token: string;
	environment: RuntimeEnvironment;
	controlId: string;
}) {
	return async (parentSignal: AbortSignal): Promise<unknown> => {
		const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(3000)]);
		const response = await fetch(
			new URL("/api/v1/poly/runtime/snapshot", config.origin),
			{
				method: "POST",
				redirect: "error",
				signal,
				headers: {
					authorization: `Bearer ${config.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					protocolVersion: 1,
					node: "poly",
					environment: config.environment,
					controlId: config.controlId,
				}),
			},
		);
		if (!response.ok) {
			void response.body?.cancel();
			throw new Error(`runtime_read_http_${response.status}`);
		}
		const reader = response.body?.getReader();
		if (!reader) throw new Error("runtime_read_empty");
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		try {
			while (true) {
				signal.throwIfAborted();
				const r = await reader.read();
				if (r.done) break;
				bytes += r.value.length;
				if (bytes > 262144) throw new Error("runtime_read_too_large");
				chunks.push(r.value);
			}
		} finally {
			void reader.cancel().catch(() => {});
		}
		signal.throwIfAborted();
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	};
}
