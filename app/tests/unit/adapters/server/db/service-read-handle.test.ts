// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/db/service-read-handle`
 * Purpose: Stable service-read handle swap and watchdog thresholds (bug.5200).
 * Scope: Fake postgres.js clients per generation; fake timers. No sockets.
 * Invariants: readers keep one handle; `$client` tagged templates and the drizzle API
 *   reach the current generation; 15 s without progress while reads time out recycles;
 *   a server 57014 is progress; pending reads reject `service_read_stalled`.
 * Side-effects: none
 * Links: src/adapters/server/db/service-read-handle.ts, work/items/bug.5200
 * @internal
 */

import type { Database } from "@cogni/db-client";
import type { InstrumentClient } from "@cogni/db-client/service";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createServiceReadHandle,
  type ServiceReadHandleOptions,
} from "@/adapters/server/db/service-read-handle";
import {
  isServiceReadStalled,
  noteServiceReadTimeout,
} from "@/shared/db/service-read-stall";

class FakeQuery extends Promise<unknown> {
  static override get [Symbol.species]() {
    return Promise;
  }
  resolve!: (value: unknown) => void;
  reject!: (err: unknown) => void;
  state: { pid: number } | null = null;
  active = false;
  text = "";
  static make(text: string): FakeQuery {
    let resolve!: (value: unknown) => void;
    let reject!: (err: unknown) => void;
    const q = new FakeQuery((res, rej) => {
      resolve = res;
      reject = rej;
    });
    q.resolve = resolve;
    q.reject = reject;
    q.text = text;
    return q;
  }
}

interface FakeGeneration {
  applicationName: string;
  queries: FakeQuery[];
  begins: Array<{ resolve(v: unknown): void; reject(e: unknown): void }>;
  end: ReturnType<typeof vi.fn>;
}

function setup(overrides: Partial<ServiceReadHandleOptions> = {}) {
  const generations: FakeGeneration[] = [];
  const calls: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const connect: ServiceReadHandleOptions["connect"] = (
    applicationName,
    instrument: InstrumentClient
  ) => {
    const gen: FakeGeneration = {
      applicationName,
      queries: [],
      begins: [],
      end: vi.fn(async () => {
        calls.push(`end:${applicationName}`);
      }),
    };
    generations.push(gen);
    const raw = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = FakeQuery.make(
          strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ""), "")
        );
        gen.queries.push(q);
        return q;
      },
      {
        unsafe: (text: string) => {
          const q = FakeQuery.make(text);
          gen.queries.push(q);
          return q;
        },
        begin: () =>
          new Promise((resolve, reject) => {
            gen.begins.push({ resolve, reject });
          }),
        end: gen.end,
        options: { connection: { application_name: applicationName } },
      }
    );
    const client = instrument(raw as unknown as Parameters<InstrumentClient>[0]);
    return {
      $client: client,
      execute: (text: string) =>
        (client as unknown as { unsafe(t: string): Promise<unknown> }).unsafe(text),
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        (client as unknown as { begin(f: typeof fn): Promise<unknown> }).begin(fn),
    } as unknown as Database;
  };
  const handle = createServiceReadHandle({
    bootId: "boot1",
    connect,
    inspectGeneration: async (applicationName) => {
      calls.push(`inspect:${applicationName}`);
      return [{ pid: 42, state: "active" }];
    },
    terminateGeneration: async (applicationName) => {
      calls.push(`terminate:${applicationName}`);
      return 1;
    },
    log: {
      info: (fields) => events.push(fields),
      warn: (fields) => events.push(fields),
    },
    ...overrides,
  });
  return { handle, generations, calls, events };
}

const pgError = (code: string) =>
  Object.assign(new Error("canceling statement due to statement timeout"), {
    name: "PostgresError",
    code,
    severity: "ERROR",
  });

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("service-read handle (bug.5200)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T15:23:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one handle whose $client tagged template and drizzle API reach the current generation", async () => {
    const { handle, generations, calls } = setup();
    const db = handle.db;
    const client = db.$client;

    const first = db.$client`select ${1} as one`;
    await flush();
    expect(generations).toHaveLength(1);
    expect(generations[0]?.applicationName).toBe("cogni_service_read:boot1:1");
    expect(generations[0]?.queries[0]?.text).toBe("select $1 as one");
    generations[0]?.queries[0]?.resolve([{ one: 1 }]);
    await expect(first).resolves.toEqual([{ one: 1 }]);

    await handle.recycle("test");
    expect(calls).toEqual([
      "inspect:cogni_service_read:boot1:1",
      "end:cogni_service_read:boot1:1",
      "terminate:cogni_service_read:boot1:1",
    ]);
    expect(handle.generation()).toBe(2);

    // Same objects the reader captured at boot now reach generation 2.
    expect(handle.db).toBe(db);
    expect(db.$client).toBe(client);
    const tagged = client`select ${2} as two`;
    const viaApi = (db as unknown as { execute(t: string): Promise<unknown> }).execute(
      "select 3"
    );
    await flush();
    expect(generations).toHaveLength(2);
    expect(generations[1]?.applicationName).toBe("cogni_service_read:boot1:2");
    expect(generations[1]?.queries.map((q) => q.text)).toEqual([
      "select $1 as two",
      "select 3",
    ]);
    expect(db.$client.options.connection.application_name).toBe(
      "cogni_service_read:boot1:2"
    );
    generations[1]?.queries[0]?.resolve([{ two: 2 }]);
    generations[1]?.queries[1]?.resolve([{ three: 3 }]);
    await expect(tagged).resolves.toEqual([{ two: 2 }]);
    await expect(viaApi).resolves.toEqual([{ three: 3 }]);
    expect(generations[0]?.end).toHaveBeenCalledWith({ timeout: 0 });
  });

  it("keeps the postgres.js query object itself (state, active, reject) for bounded readers", async () => {
    const { handle, generations } = setup();
    const pending = handle.db.$client`select 1`;
    expect(pending).toBe(generations[0]?.queries[0]);
    expect(pending).toHaveProperty("active", false);
  });

  it("recycles 15 s after the last progress while reads time out, rejecting pending reads with service_read_stalled", async () => {
    const { handle, generations, events } = setup();
    const read = handle.db.$client`select 1`;
    const tx = (
      handle.db as unknown as { transaction(fn: () => Promise<unknown>): Promise<unknown> }
    ).transaction(async () => 1);
    const readOutcome = read.then(
      () => "resolved",
      (err: unknown) => err
    );
    const txOutcome = tx.then(
      () => "resolved",
      (err: unknown) => err
    );
    await flush();

    await vi.advanceTimersByTimeAsync(2_500);
    noteServiceReadTimeout(handle.db);
    await vi.advanceTimersByTimeAsync(12_400); // 14.9 s
    expect(handle.generation()).toBe(1);

    await vi.advanceTimersByTimeAsync(100); // 15 s
    await flush();
    expect(handle.generation()).toBe(2);
    const readErr = await readOutcome;
    const txErr = await txOutcome;
    expect(isServiceReadStalled(readErr)).toBe(true);
    expect(readErr).toMatchObject({
      code: "service_read_stalled",
      message: "service_read_stalled",
    });
    expect(isServiceReadStalled(txErr)).toBe(true);

    const stalled = events.find((e) => e.event === "adapter.db_service_read.stalled");
    expect(stalled).toMatchObject({
      generation: 1,
      application_name: "cogni_service_read:boot1:1",
      backend_count: 1,
      backends: [{ pid: 42, state: "active" }],
    });
    const recycled = events.filter((e) => e.event === "adapter.db_service_read.recycled");
    expect(recycled).toHaveLength(1);
    expect(recycled[0]).toMatchObject({
      reason: "watchdog",
      generation: 1,
      next_generation: 2,
      terminated: 1,
      stall_ms: 15_000,
      rejected_reads: 2,
      terminate_error: null,
    });
    expect(generations[0]?.end).toHaveBeenCalledWith({ timeout: 0 });
  });

  it("counts a server 57014 as progress and never recycles a slow but answering pool", async () => {
    const { handle, generations } = setup();
    for (let i = 0; i < 16; i++) {
      const read = handle.db.$client`select pg_sleep(3)`;
      void read.then(
        () => {},
        () => {}
      );
      await vi.advanceTimersByTimeAsync(2_500);
      noteServiceReadTimeout(handle.db);
      generations[0]?.queries[i]?.reject(pgError("57014"));
      await flush();
    }
    // 40 s of timeouts, each answered by the server.
    expect(handle.generation()).toBe(1);
    expect(generations).toHaveLength(1);
  });

  it("does not count a client-side error as progress", async () => {
    const { handle, generations } = setup();
    for (let i = 0; i < 8; i++) {
      const read = handle.db.$client`select 1`;
      void read.then(
        () => {},
        () => {}
      );
      await vi.advanceTimersByTimeAsync(2_500);
      noteServiceReadTimeout(handle.db);
      generations[0]?.queries[i]?.reject(
        Object.assign(new Error("canceling statement due to user request"), {
          code: "57014",
        })
      );
      await flush();
    }
    expect(handle.generation()).toBe(2);
  });

  it("does not recycle without a timeout, and a lone slow read after idle gets the full window", async () => {
    const { handle, generations } = setup();
    // Idle for a minute, then one read that times out once and completes at 10 s.
    await vi.advanceTimersByTimeAsync(60_000);
    const read = handle.db.$client`select 1`;
    void read.then(
      () => {},
      () => {}
    );
    await vi.advanceTimersByTimeAsync(2_500);
    noteServiceReadTimeout(handle.db);
    await vi.advanceTimersByTimeAsync(7_500);
    generations[0]?.queries[0]?.resolve([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(handle.generation()).toBe(1);
  });

  it("infers a timeout from a read pending past the pool's 10 s cap", async () => {
    const { handle } = setup();
    const read = handle.db.$client`select 1`;
    const outcome = read.then(
      () => "resolved",
      (err: unknown) => err
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await flush();
    expect(handle.generation()).toBe(2);
    expect(isServiceReadStalled(await outcome)).toBe(true);
  });

  it("fails reads fast during a recycle and bounds the termination to 2 s", async () => {
    const { handle, generations, events } = setup({
      terminateGeneration: () => new Promise<number>(() => {}),
    });
    const read = handle.db.$client`select 1`;
    void read.then(
      () => {},
      () => {}
    );
    await flush();
    const recycling = handle.recycle("test");
    await flush();
    // Old generation retired, next not yet swapped in: reads fail fast.
    expect(handle.generation()).toBe(1);
    const during = handle.db.$client`select 2`;
    await expect(during).rejects.toMatchObject({ code: "service_read_stalled" });
    const duringTx = (
      handle.db as unknown as { transaction(fn: () => Promise<unknown>): Promise<unknown> }
    ).transaction(async () => 1);
    await expect(duringTx).rejects.toMatchObject({ code: "service_read_stalled" });
    expect(generations[0]?.begins).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2_000);
    const result = await recycling;
    expect(result).toMatchObject({
      generation: 1,
      nextGeneration: 2,
      terminated: 0,
      terminateError: "terminate_timeout",
    });
    expect(handle.generation()).toBe(2);
    expect(
      events.find((e) => e.event === "adapter.db_service_read.recycled")
    ).toMatchObject({ terminate_error: "terminate_timeout" });
  });

  it("keeps every generation tag under Postgres' 63-byte application_name limit", () => {
    const { handle } = setup({ bootId: "mj1a2b3c4d5e6f" });
    expect(Buffer.byteLength(handle.applicationName())).toBeLessThanOrEqual(63);
    expect(handle.applicationName()).toMatch(/^cogni_service_read:mj1a2b3c4d5e6f:1$/);
  });
});
