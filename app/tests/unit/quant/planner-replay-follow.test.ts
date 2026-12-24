// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// task.1791071242: the replay takes captures from a converter that is still writing them.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DONE_FILE,
	followCaptures,
} from "../../../../scripts/quant/planner-replay-follow";

function dir(): string {
	return mkdtempSync(join(tmpdir(), "follow-"));
}

async function drain(
	gen: AsyncGenerator<string>,
	each: (file: string) => void = () => {},
): Promise<string[]> {
	const out: string[] = [];
	for await (const f of gen) {
		out.push(f.slice(f.lastIndexOf("/") + 1));
		each(f);
	}
	return out;
}

describe("followCaptures", () => {
	it("yields finished captures in name order, skips an unfinished .part, and ends at .done", async () => {
		const d = dir();
		writeFileSync(join(d, "b.jsonl"), "");
		writeFileSync(join(d, "a.jsonl"), "");
		writeFileSync(join(d, "c.jsonl.part"), "");
		writeFileSync(join(d, DONE_FILE), "");
		const got = await drain(followCaptures(d, { sleep: async () => {} }), (f) =>
			rmSync(f),
		);
		expect(got).toEqual(["a.jsonl", "b.jsonl"]);
		rmSync(d, { recursive: true });
	});

	it("waits for a capture that lands after it started, then for .done", async () => {
		const d = dir();
		let polls = 0;
		const sleep = async () => {
			polls++;
			if (polls === 2) writeFileSync(join(d, "late.jsonl"), "");
			if (polls === 4) writeFileSync(join(d, DONE_FILE), "");
		};
		const got = await drain(followCaptures(d, { sleep }), (f) => rmSync(f));
		expect(got).toEqual(["late.jsonl"]);
		expect(polls).toBe(4);
		rmSync(d, { recursive: true });
	});

	it("reads the sentinel before the listing, so a capture renamed just before .done is not lost", async () => {
		// The converter renames its last capture, then writes .done. A listing taken
		// before the rename but a sentinel read after it would end the replay early.
		const calls: string[] = [];
		const files = new Set<string>();
		const gen = followCaptures("/q", {
			exists: () => {
				calls.push("exists");
				return true;
			},
			list: () => {
				calls.push("list");
				return [...files];
			},
			sleep: async () => {},
		});
		files.add("last.jsonl");
		expect(
			await drain(gen, (f) => files.delete(f.slice(f.lastIndexOf("/") + 1))),
		).toEqual(["last.jsonl"]);
		expect(calls.slice(0, 2)).toEqual(["exists", "list"]);
	});

	it("does not yield a capture twice when the consumer leaves it on disk", async () => {
		const d = dir();
		writeFileSync(join(d, "a.jsonl"), "");
		writeFileSync(join(d, DONE_FILE), "");
		expect(await drain(followCaptures(d, { sleep: async () => {} }))).toEqual([
			"a.jsonl",
		]);
		rmSync(d, { recursive: true });
	});

	it("fails instead of hanging when no capture and no .done arrive", async () => {
		const d = dir();
		let t = 0;
		const gen = followCaptures(d, {
			pollMs: 1000,
			idleMaxMs: 3000,
			now: () => t,
			sleep: async (ms) => {
				t += ms;
			},
		});
		await expect(drain(gen)).rejects.toThrow(/no capture and no \.done/);
		expect(existsSync(d)).toBe(true);
		rmSync(d, { recursive: true });
	});

	it("counts the time a consumer spends on a capture as progress, not idle", async () => {
		const d = dir();
		writeFileSync(join(d, "a.jsonl"), "");
		let t = 0;
		const sleep = async (ms: number) => {
			t += ms;
			if (t >= 1000) writeFileSync(join(d, DONE_FILE), "");
		};
		const got = await drain(
			followCaptures(d, { pollMs: 500, idleMaxMs: 1500, now: () => t, sleep }),
			(f) => {
				t += 10_000; // a long replay of one capture
				rmSync(f);
			},
		);
		expect(got).toEqual(["a.jsonl"]);
		rmSync(d, { recursive: true });
	});
});
