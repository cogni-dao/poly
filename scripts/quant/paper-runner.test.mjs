// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, enroll, validate, verifyEnrollment } from "./paper-runner.mjs";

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

assert.throws(() => validate({ ...spec, alias: "a".repeat(33) }), /identity/);
assert.throws(
	() => validate({ ...spec, experimentId: " experiment" }),
	/identity/,
);
assert.throws(
	() => validate({ ...spec, experimentId: "a".repeat(121) }),
	/identity/,
);
assert.throws(() => validate({ ...spec, experimentId: "e\u0301" }), /identity/);
const root = await mkdtemp(join(tmpdir(), "paper-reservation-"));
const originalFetch = globalThis.fetch;
let registrations = 0;
try {
	globalThis.fetch = async (url) => {
		if (new URL(url).pathname === "/version")
			return { ok: true, json: async () => ({ buildSha }) };
		registrations++;
		throw new Error("uncertain registration");
	};
	const first = join(root, "first.json"),
		second = join(root, "second.json");
	await writeFile(first, JSON.stringify(spec));
	await writeFile(second, JSON.stringify({ ...spec, alias: "other" }));
	await assert.rejects(enroll(root, first), /uncertain registration/);
	await assert.rejects(enroll(root, second), { code: "EEXIST" });
	assert.equal(registrations, 1);
} finally {
	globalThis.fetch = originalFetch;
	await rm(root, { recursive: true, force: true });
}

// task.1791071145: an E0 (engineVersion v0) draft from the preset emitter pins through make-spec.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const e0Root = await mkdtemp(join(tmpdir(), "paper-e0-"));
try {
	const emitted = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			join(repoRoot, "scripts/quant/maker-preset-drafts.ts"),
			"--out",
			e0Root,
			"--condition",
			"condition",
			"--tokens",
			"one,two",
			"--stop-at",
			new Date(Date.now() + 3600000).toISOString(),
			"--run-tag",
			"e0proof",
			"--build-sha",
			buildSha,
			"--only",
			"E0",
		],
		{ cwd: repoRoot, encoding: "utf8" },
	);
	assert.equal(emitted.status, 0, emitted.stderr);
	const draftPath = join(e0Root, "draft-e0.json");
	const draft = JSON.parse(await readFile(draftPath, "utf8"));
	assert.equal(draft.config.config.engineVersion, "v0");
	const pinnedRun = spawnSync(
		process.execPath,
		[
			join(repoRoot, "scripts/quant/paper-runner.mjs"),
			"make-spec",
			e0Root,
			draftPath,
		],
		{ cwd: repoRoot, encoding: "utf8" },
	);
	assert.equal(pinnedRun.status, 0, pinnedRun.stderr);
	const pinned = JSON.parse(pinnedRun.stdout);
	assert.equal(validate(pinned), pinned);
	assert.equal(pinned.arm, "E0");
	assert.equal(pinned.configDigest, digest(draft.config.config));
	assert.throws(
		() =>
			validate({
				...pinned,
				config: {
					...pinned.config,
					config: { ...pinned.config.config, engineVersion: "v2" },
				},
			}),
		/v0 or v1 condition/,
	);
} finally {
	await rm(e0Root, { recursive: true, force: true });
}
