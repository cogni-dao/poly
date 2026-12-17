// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Isolated native process launcher, only test-owned endpoints and DB. */
import { createServer } from "node:http";
import { CORE_TEST_ENV } from "../../../_fixtures/env/base-env";

async function main() {
	if (process.argv[2] === "app") {
		Object.assign(process.env, { ...CORE_TEST_ENV, ...process.env });
		const {
			POST,
		} = require("../../../../src/app/api/v1/poly/runtime/snapshot/route.ts");
		process.on("message", async (message) => {
			if (
				!message ||
				typeof message !== "object" ||
				!("op" in message) ||
				message.op !== "unfinished"
			)
				return;
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
				},
			});
			const response = await POST(
				new Request("http://localhost/api/v1/poly/runtime/snapshot", {
					method: "POST",
					headers: {
						authorization: `Bearer ${process.env.POLY_RUNTIME_READ_TOKEN}`,
					},
					body: stream,
					duplex: "half",
				} as RequestInit),
			);
			process.send?.({
				op: "unfinished-result",
				status: response.status,
				bodyCancelled: cancelled,
				error: await response.json(),
			});
		});
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(Buffer.from(chunk));
			const response = await POST(
				new Request("http://localhost/api/v1/poly/runtime/snapshot", {
					method: "POST",
					headers: { authorization: req.headers.authorization ?? "" },
					body: Buffer.concat(chunks),
				}),
			);
			res.writeHead(response.status, Object.fromEntries(response.headers));
			res.end(await response.text());
		});
		server.listen(0, "127.0.0.1", () =>
			process.send?.({
				port: (server.address() as { port: number }).port,
				pid: process.pid,
			}),
		);
		process.on("message", (m) => {
			if (m === "stop") {
				server.closeAllConnections();
				server.close(() => process.exit(0));
			}
		});
	} else {
		if (process.env.DATABASE_URL || process.env.DATABASE_SERVICE_URL)
			throw new Error("worker_received_database_secret");
		const {
			startPassiveServer,
		} = require("../../../../../sidecars/trader/src/passive-server.ts");
		const config = JSON.parse(process.env.PASSIVE_TEST_CONFIG ?? "{}");
		const h = await startPassiveServer(config, { host: "127.0.0.1" });
		process.send?.({
			port: (h.server.address() as { port: number }).port,
			pid: process.pid,
			bootId: h.bootId,
		});
		process.on("message", (m) => {
			if (m === "stop") void h.stop().then(() => process.exit(0));
		});
	}
}
void main().catch((error) => {
	const record = {
		type: "fixture_error",
		errorClass:
			error instanceof Error &&
			[
				"Error",
				"SyntaxError",
				"TypeError",
				"ReferenceError",
				"RangeError",
			].includes(error.name)
				? error.name
				: "Error",
		code:
			error &&
			typeof error === "object" &&
			"code" in error &&
			/^ERR_[A-Z_]{1,60}$/.test(String(error.code))
				? String(error.code)
				: "FIXTURE_STARTUP_FAILED",
		firstLine: "isolated_child_startup_failed",
	};
	process.send?.(record);
	console.error(JSON.stringify(record));
	process.exit(1);
});
