import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { MarketMakerConfigSchema } from "../../../app/src/features/algorithms/market-maker/definition";
import {
	type MarketMakerConfig,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
} from "../../../app/src/features/algorithms/market-maker/planner/plan";
import { MARKET_MAKER_REFERENCE_CONFIG } from "../../../app/src/features/algorithms/market-maker/presets";
import {
	type CaptureHeader,
	DEFAULT_REPLAY_OPTIONS,
	finishCapture,
	parseCaptureLine,
	type ReplayEvent,
	runReplay,
} from "../../../scripts/quant/planner-replay-lib";

const P = MarketMakerConfigSchema.parse({
	...MARKET_MAKER_REFERENCE_CONFIG,
	minHalfSpreadCents: 1,
	pairSum: 0.98,
	maxHedgePairSum: 0.05,
	maxUnhedgedCostUsd: 2,
	inventoryCapShares: 5,
}) as MarketMakerConfig;
const U = {
	...P,
	inventoryCapShares: 1000,
	maxUnhedgedCostUsd: 1000,
	marketCapUsd: 10000,
};
(async () => {
	const f = process.argv[2] as string;
	let header: CaptureHeader | null = null;
	const ev: ReplayEvent[] = [];
	for await (const line of createInterface({ input: createReadStream(f) })) {
		if (!line) continue;
		const r = parseCaptureLine(line);
		if (r.header) header = r.header;
		ev.push(...r.events);
	}
	const cap = finishCapture(header as CaptureHeader, ev);
	let intents = 0;
	const r = runReplay(
		cap,
		U,
		{
			plan: (i, c) => {
				const p = planTwoSidedQuotes(i, c);
				intents += p.intents.length;
				return p;
			},
			gameStateKey: marketMakerGameStateKey,
		},
		DEFAULT_REPLAY_OPTIONS,
	);
	console.log(
		f.split("/").pop(),
		"cycles",
		r.cycles,
		"intents",
		intents,
		"postOnlyRejects",
		r.postOnlyRejects,
		"fills",
		r.fills.length,
	);
	console.log(
		Object.entries(r.refusedByReason)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 10),
	);
})();
