// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Canonical nonsecret lane bindings. No environment reads or network I/O. */
export type RuntimeEnvironment = "candidate-a" | "preview" | "production";
export type RuntimeTarget = "app" | "trader";
const hosts = {
	"candidate-a": {
		app: "poly-test.cognidao.org",
		trader: "poly-trader-test.cognidao.org",
	},
	preview: {
		app: "poly-preview.cognidao.org",
		trader: "poly-trader-preview.cognidao.org",
	},
	production: { app: "poly.cognidao.org", trader: "poly-trader.cognidao.org" },
} as const;
export function resolveRuntimeEndpoint(args: {
	node: "poly";
	environment: string;
	target: RuntimeTarget;
	origins: Readonly<Record<string, string | undefined>>;
}) {
	if (args.node !== "poly" || !Object.hasOwn(hosts, args.environment))
		throw new Error("runtime_environment_invalid");
	const environment = args.environment as RuntimeEnvironment;
	const key = `POLY_RUNTIME_${args.target === "app" ? "APP" : "WORKER"}_ORIGIN_${environment.toUpperCase().replaceAll("-", "_")}`;
	const configured = args.origins[key];
	if (!configured) throw new Error("runtime_endpoint_missing");
	const expected = `https://${hosts[environment][args.target]}`;
	if (configured !== expected && configured !== `${expected}/`)
		throw new Error("runtime_endpoint_invalid");
	return {
		origin: expected,
		environment,
		service: args.target === "app" ? "poly" : "poly-trader",
		protocolVersion: 1 as const,
	};
}
