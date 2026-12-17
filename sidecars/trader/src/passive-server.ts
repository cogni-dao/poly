// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Native passive service. One useful-work probe at a time; no execution port. */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { RuntimeVersionSchema } from "@cogni/poly-node-contracts";
import { createPassivePlanner } from "@cogni/poly-trading-runtime";
import type { PassiveConfig } from "./config";
import { createRuntimeReadClient } from "./read-client";
export async function startPassiveServer(
	config: PassiveConfig,
	deps?: {
		readSnapshot?: (signal: AbortSignal) => Promise<unknown>;
		host?: string;
	},
) {
	const bootId = randomUUID();
	const version = RuntimeVersionSchema.parse({
		service: "poly-trader",
		node: "poly",
		environment: config.environment,
		protocolVersion: 1,
		supportedProtocolVersions: [1],
		buildSha: config.buildSha,
		bootId,
		imageDigest: config.imageDigest,
		configFingerprint: config.configFingerprint,
	});
	const planner = createPassivePlanner({
		environment: config.environment,
		buildSha: config.buildSha,
		now: Date.now,
		readSnapshot:
			deps?.readSnapshot ??
			createRuntimeReadClient({
				origin: config.appOrigin,
				token: config.readToken,
				environment: config.environment,
				controlId: config.controlId,
			}),
	});
	let active = false;
	const server = createServer(async (req, res) => {
		res.setHeader("cache-control", "no-store");
		res.setHeader("content-type", "application/json");
		if (req.method === "GET" && req.url === "/version") {
			res.end(JSON.stringify(version));
			return;
		}
		const supplied = req.headers.authorization?.match(
			/^Bearer ([A-Za-z0-9_-]{32,256})$/,
		)?.[1];
		if (
			!supplied ||
			!timingSafeEqual(
				createHash("sha256").update(supplied).digest(),
				createHash("sha256").update(config.probeToken).digest(),
			)
		) {
			res.statusCode = 401;
			res.end('{"error":"runtime_auth_invalid"}');
			return;
		}
		if (req.url === "/dispatch") {
			res.statusCode = 403;
			res.end('{"error":"passive_dispatch_refused"}');
			return;
		}
		if (req.method !== "GET" || req.url !== "/readyz") {
			res.statusCode = 404;
			res.end('{"error":"not_found"}');
			return;
		}
		if (active) {
			res.statusCode = 503;
			res.end('{"error":"runtime_probe_busy"}');
			return;
		}
		active = true;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 3000);
		res.on("close", () => controller.abort());
		try {
			const result = await planner.probe(controller.signal);
			controller.signal.throwIfAborted();
			const ready = result.evaluation.decision.status !== "blocked";
			res.statusCode = ready ? 200 : 503;
			res.end(
				JSON.stringify({
					status: ready ? "ready" : "not_ready",
					...version,
					...result,
					decision: {
						status: result.evaluation.decision.status,
						reason: result.evaluation.decision.reason,
						inputSnapshotId: result.evaluation.lineage.input_snapshot_id,
					},
				}),
			);
		} catch {
			res.statusCode = 503;
			res.end(
				'{"status":"not_ready","mode":"passive","productionDispatch":"refused","error":"runtime_snapshot_unavailable"}',
			);
		} finally {
			clearTimeout(timer);
			active = false;
		}
	});
	server.requestTimeout = 4000;
	server.headersTimeout = 4000;
	server.timeout = 4000;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, deps?.host ?? "0.0.0.0", () => resolve());
	});
	return {
		server,
		bootId,
		version,
		stop: () =>
			new Promise<void>((resolve, reject) => {
				server.close((e) => (e ? reject(e) : resolve()));
				server.closeAllConnections();
			}),
	};
}
