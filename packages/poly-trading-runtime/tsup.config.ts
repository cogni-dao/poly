import { defineConfig } from "tsup";
export default defineConfig({
	entry: [
		"src/index.ts",
		"src/contract.ts",
		"src/market-maker/definition.ts",
		"src/market-maker/control.ts",
		"src/market-maker/planner/plan.ts",
		"src/market-maker/planner/input-split.ts",
		"src/market-maker/planner/rank-markets.ts",
		"src/market-maker/planner/stale-bids.ts",
	],
	format: ["esm"],
	dts: false,
	clean: false,
	platform: "node",
});
