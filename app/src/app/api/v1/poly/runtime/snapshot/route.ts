// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Bounded service-authenticated read-only maker replay. No placement surface. */
import {
	authenticateRuntimeRead,
	readRuntimeSnapshot,
} from "@/app/_facades/trading-runtime.server";
import { RuntimeReadError } from "@/features/trading-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(3000)]);
	const deadlineAt = Date.now() + 3000;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		authenticateRuntimeRead(request.headers.get("authorization"));
		const result = await Promise.race([
			(async () => {
				const reader = request.body?.getReader();
				if (!reader) throw new RuntimeReadError("runtime_request_invalid", 400);
				let bytes = 0;
				const chunks: Uint8Array[] = [];
				try {
					while (true) {
						signal.throwIfAborted();
						const r = await reader.read();
						if (r.done) break;
						bytes += r.value.length;
						if (bytes > 4096)
							throw new RuntimeReadError("runtime_request_too_large", 413);
						chunks.push(r.value);
					}
				} finally {
					void reader.cancel().catch(() => {});
				}
				signal.throwIfAborted();
				let body: unknown;
				try {
					body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				} catch {
					throw new RuntimeReadError("runtime_request_invalid", 400);
				}
				return readRuntimeSnapshot(body, signal, deadlineAt);
			})(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new RuntimeReadError("runtime_deadline_exceeded")),
					Math.max(0, deadlineAt - Date.now()),
				);
			}),
		]);
		signal.throwIfAborted();
		if (Date.now() >= deadlineAt)
			throw new RuntimeReadError("runtime_deadline_exceeded");
		const payload = JSON.stringify(result);
		if (Buffer.byteLength(payload) > 262144)
			throw new RuntimeReadError("runtime_snapshot_too_large");
		return new Response(payload, {
			headers: {
				"cache-control": "no-store",
				"content-type": "application/json",
			},
		});
	} catch (error) {
		const known = error instanceof RuntimeReadError;
		return Response.json(
			{ error: known ? error.code : "runtime_snapshot_unavailable" },
			{
				status: known ? error.status : 503,
				headers: {
					"cache-control": "no-store",
					"content-type": "application/json",
				},
			},
		);
	} finally {
		if (timer) clearTimeout(timer);
	}
}
