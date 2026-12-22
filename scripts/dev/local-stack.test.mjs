// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Run: node scripts/dev/local-stack.test.mjs
// The SCRAM fixture was made by postgres:15 for a throwaway password inside a rolled-back
// transaction; it is not a stack credential.
// Links: https://poly.cognidao.org/work/items/bug.5255
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	alterRoleSql,
	findStalePackages,
	localSidecarPort,
	roleTargets,
	scramMatches,
} from "./local-stack.mjs";

const FIXTURE =
	"SCRAM-SHA-256$4096:JirTt76hArT/Rt2DxzxSHQ==$ed61dMHwgp540mc57/PvIKPfUIkNZVQmmLLyrRDN0sM=:5Nmuj+UKhbH5i/AHwjunWVvF2uB6Xexw+p0PLzdV7rA=";

// scramMatches: Postgres-made verifier.
assert.equal(scramMatches(FIXTURE, "fixture-pass'quote"), true);
assert.equal(scramMatches(FIXTURE, "fixture-pass"), false);
assert.equal(scramMatches("md5abc", "x"), false);
assert.equal(scramMatches("", "x"), false);
assert.equal(scramMatches(null, "x"), false);

// roleTargets: roles and passwords come from the three URLs.
const env = {
	DATABASE_URL: "postgresql://app_poly:a%40b@127.0.0.1:55488/cogni_poly",
	DATABASE_SERVICE_URL:
		"postgresql://service_poly:s@127.0.0.1:55488/cogni_poly",
	DATABASE_MIGRATION_URL:
		"postgresql://migration_poly:m@127.0.0.1:55488/cogni_poly",
};
assert.deepEqual(
	roleTargets(env).map((t) => [t.role, t.password]),
	[
		["app_poly", "a@b"],
		["service_poly", "s"],
		["migration_poly", "m"],
	],
);
assert.throws(
	() => roleTargets({ ...env, DATABASE_SERVICE_URL: undefined }),
	/DATABASE_SERVICE_URL/,
);
assert.throws(
	() => roleTargets({ ...env, DATABASE_URL: 'postgresql://x";drop:p@h/d' }),
	/unexpected role name/,
);

// alterRoleSql: quotes are doubled.
assert.equal(
	alterRoleSql("app_poly", "it's"),
	`ALTER ROLE "app_poly" PASSWORD 'it''s';\n`,
);

// localSidecarPort: only loopback URLs start a local sidecar.
assert.equal(localSidecarPort("http://127.0.0.1:9100"), 9100);
assert.equal(localSidecarPort("http://localhost:9200/"), 9200);
assert.equal(localSidecarPort("http://paper-sidecar:9100"), null);
assert.equal(localSidecarPort(undefined), null);

// findStalePackages: src newer than the last dist write is stale; missing dist is left to the CLI.
const root = mkdtempSync(join(tmpdir(), "local-stack-"));
try {
	const pkg = (name, { dist = true, srcTime, distTime }) => {
		const dir = join(root, "packages", name);
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: `@t/${name}`, scripts: { build: "tsup" } }),
		);
		writeFileSync(join(dir, "src/index.ts"), "export {};\n");
		const old = new Date("2026-01-01T00:00:00Z");
		utimesSync(join(dir, "package.json"), old, old);
		utimesSync(join(dir, "src/index.ts"), srcTime, srcTime);
		if (dist) {
			mkdirSync(join(dir, "dist"), { recursive: true });
			writeFileSync(join(dir, "dist/index.js"), "\n");
			utimesSync(join(dir, "dist/index.js"), distTime, distTime);
		}
	};
	const t1 = new Date("2026-06-01T00:00:00Z");
	const t2 = new Date("2026-06-02T00:00:00Z");
	pkg("fresh", { srcTime: t1, distTime: t2 });
	pkg("stale", { srcTime: t2, distTime: t1 });
	pkg("nodist", { dist: false, srcTime: t2 });
	assert.deepEqual(findStalePackages(root), ["@t/stale"]);
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log("local-stack tests ok");
