// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import assert from "node:assert/strict";
import { digest, validate, verifyEnrollment } from "./paper-runner.mjs";

const config = {
	market: { kind: "condition", conditionId: "condition" },
	maxMarkets: 1,
	config: { engineVersion: "v1" },
};
const configDigest = digest(config.config),
	buildSha = "a".repeat(40);
const version = digest({
	algorithm_id: "poly.market-maker.two-sided",
	implementation_revision: buildSha,
	code_version: "market-maker/two-sided-v1",
	input_contract_version: "market-maker-facts-v2",
	config_schema_version: "market-maker-config-v5",
	config_hash: configDigest,
});
const spec = {
	alias: "proof",
	arm: "proof",
	experimentId: "experiment",
	stopPolicy: "first_order",
	stopAt: new Date(Date.now() + 60000).toISOString(),
	buildSha,
	config,
	configDigest,
	version,
	tokenIds: ["one", "two"],
};
assert.equal(validate(spec), spec);
assert.throws(
	() =>
		validate({
			...spec,
			config: { ...config, config: { ...config.config, sizeShares: 5 } },
		}),
	/digest mismatch/,
);
assert.throws(
	() => validate({ ...spec, tokenIds: ["one", "one"] }),
	/two token IDs/,
);
const expired = { ...spec, stopAt: new Date(Date.now() - 60000).toISOString() };
assert.throws(() => validate(expired), /deadline/);
assert.equal(validate(expired, false), expired);
const enrollment = {
	experimentId: spec.experimentId,
	arm: spec.arm,
	stopPolicy: spec.stopPolicy,
	stopAt: spec.stopAt,
	retiredAt: null,
};
assert.equal(verifyEnrollment(enrollment, spec), true);
assert.equal(
	verifyEnrollment({ ...enrollment, stopPolicy: "continuous" }, spec),
	false,
);
assert.equal(
	verifyEnrollment({ ...enrollment, retiredAt: spec.stopAt }, spec),
	false,
);
const exactSecond = new Date(
	Math.floor(Date.now() / 1000) * 1000 + 60000,
).toISOString();
const offsetSpec = { ...spec, stopAt: exactSecond.replace(".000Z", "+00:00") };
assert.equal(
	verifyEnrollment(
		{ ...enrollment, stopAt: exactSecond.replace(".000Z", "Z") },
		offsetSpec,
	),
	true,
);
assert.equal(
	verifyEnrollment(
		{
			...enrollment,
			stopAt: new Date(Date.parse(exactSecond) + 1000).toISOString(),
		},
		offsetSpec,
	),
	false,
);
