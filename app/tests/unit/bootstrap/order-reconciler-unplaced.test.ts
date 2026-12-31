// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Recovery reads may repair accepted orders, never infer nonexecution or PLACE. */
import { describe, expect, it, vi } from "vitest";
import type { OrderReconcilerDeps } from "@/bootstrap/jobs/order-reconciler.job";
import { ACCOUNT_UNAVAILABLE_EXCLUDE_MS, ORDER_RECONCILER_METRICS, runReconcileOnce } from "@/bootstrap/jobs/order-reconciler.job";
import type { LedgerRow } from "@/features/trading/order-ledger.types";

const NOW = new Date("2026-10-16T00:00:00Z");
function row(overrides: Partial<LedgerRow> = {}): LedgerRow {
  return {
		target_id: "target",
		fill_id: "fill",
		observed_at: NOW,
    client_order_id: "coid-1",
    billing_account_id: "acct-1",
    order_id: null,
    status: "pending",
		position_lifecycle: null,
    mode: "live",
		created_at: new Date("2020-01-01"),
		updated_at: new Date("2020-01-01"),
		synced_at: null,
		attributes: { size_usdc: 5 },
		...overrides,
	};
}
function harness(rows: LedgerRow[], getOrder = vi.fn()) {
	const updateStatus = vi.fn(async () => {});
	const markSynced = vi.fn(async () => {});
	const markReconcileAttempted = vi.fn(async () => {});
	const leaf = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	const place = vi.fn();
	const deps = {
		ledger: {
			listOpenOrPending: async () => rows,
			updateStatus,
			markSynced,
			markReconcileAttempted,
			insertPending: place,
		},
		getOrderForTenant: getOrder,
		logger: { ...leaf, child: () => leaf },
		metrics: { incr: vi.fn(), observe: vi.fn() },
		notFoundGraceMs: 1,
		clock: () => NOW,
	} as unknown as OrderReconcilerDeps;
	return {
		deps,
		leaf,
		updateStatus,
		markSynced,
		markReconcileAttempted,
		getOrder,
		place,
	};
}
function receipt(overrides: Record<string, unknown> = {}) {
	return {
		order_id: "venue-1",
		client_order_id: "coid-1",
		status: "filled",
		filled_size_usdc: 2,
		fill_price: 0.5,
		total_shares: 4,
		submitted_at: NOW.toISOString(),
		attributes: { realizedFillSource: "clob_associated_trades" },
    ...overrides,
  };
}

describe("read-only conservative order recovery", () => {
	it.each(["live", "paper"] as const)(
		"never terminalizes old unknown-ID %s execution",
		async (mode) => {
			const h = harness([row({ mode })]);
    await runReconcileOnce(h.deps);
    expect(h.updateStatus).not.toHaveBeenCalled();
    expect(h.getOrder).not.toHaveBeenCalled();
			expect(h.markSynced).toHaveBeenCalledWith([]);
			expect(h.markReconcileAttempted).toHaveBeenCalledWith(["coid-1"]);
			expect(h.place).not.toHaveBeenCalled();
		},
	);
	it("does not release old not_found orders, but records the typed read", async () => {
		const h = harness(
			[row({ order_id: "venue-1" })],
			vi.fn(async () => ({ status: "not_found" })),
		);
    await runReconcileOnce(h.deps);
    expect(h.updateStatus).not.toHaveBeenCalled();
		expect(h.markSynced).toHaveBeenCalledWith(["coid-1"]);
		expect(h.markReconcileAttempted).toHaveBeenCalledWith(["coid-1"]);
  });
	it.each(["error", "partial"] as const)(
		"repairs %s from an exact authenticated order read",
		async (status) => {
			const h = harness(
				[row({ order_id: "venue-1", status, mode: "paper" })],
				vi.fn(async () => ({ found: receipt() })),
			);
    await runReconcileOnce(h.deps);
			expect(h.getOrder).toHaveBeenCalledWith("acct-1", "venue-1", "paper");
			expect(h.updateStatus).toHaveBeenCalledWith(
				expect.objectContaining({
      client_order_id: "coid-1",
					order_id: "venue-1",
					status: "filled",
					filled_size_usdc: 2,
					total_shares: 4,
					realized_fill_source: "clob_associated_trades",
				}),
			);
			expect(h.place).not.toHaveBeenCalled();
		},
	);
	it.each([undefined, "", "  ", "invalid", "2", 2])(
		"unavailable realized zero with sizeMatched=%s never releases intent",
		async (sizeMatched) => {
			const h = harness(
				[row({ order_id: "venue-1", status: "canceled" })],
				vi.fn(async () => ({
					found: receipt({
						status: "canceled",
						filled_size_usdc: 0,
						fill_price: undefined,
						total_shares: undefined,
						attributes: { sizeMatched, realizedFillSource: "unavailable" },
					}),
				})),
			);
			await runReconcileOnce(h.deps);
			for (const [update] of h.updateStatus.mock.calls as unknown as Array<
				[Record<string, unknown>]
			>)
				expect(update.final_order_observation).toBeUndefined();
		},
	);
	it.each([0, "0"])(
		"explicit final zero sizeMatched=%s records independent zero proof",
		async (sizeMatched) => {
			const h = harness(
				[row({ order_id: "venue-1", status: "canceled" })],
				vi.fn(async () => ({
					found: receipt({
						status: "canceled",
						filled_size_usdc: 0,
						fill_price: undefined,
						total_shares: undefined,
						attributes: { sizeMatched, realizedFillSource: "unavailable" },
					}),
				})),
			);
			await runReconcileOnce(h.deps);
			expect(h.updateStatus).toHaveBeenCalledWith(
				expect.objectContaining({
					final_order_observation: expect.objectContaining({
						order_id: "venue-1",
						filled_size_usdc: 0,
						fill_evidence: "explicit_zero_size_matched",
					}),
				}),
			);
		},
	);
	it("records coherent canceled fill proof but does not fabricate it from a limit", async () => {
		const h = harness(
			[row({ order_id: "venue-1", status: "canceled" })],
			vi.fn(async () => ({ found: receipt({ status: "canceled" }) })),
		);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				final_order_observation: expect.objectContaining({
					filled_size_usdc: 2,
					fill_evidence: "clob_associated_trades",
				}),
			}),
		);
	});
  it.each([
    ["live", "clob_associated_trades"],
    ["paper", undefined],
    ["paper", "paper_order_receipt"],
  ] as const)("keeps %s source=%s cost regression unresolved until coherent proof", async (mode, source) => {
    const prior = row({
      mode,
			order_id: "venue-1",
			status: "partial",
			executed_shares: 10,
			attributes: {
				size_usdc: 8,
				filled_size_usdc: 8,
        submitted_at: NOW.toISOString(),
        ...(source ? { realized_fill_source: source } : {}),
			},
		});
		const get = vi
			.fn()
			.mockResolvedValueOnce({
				found: receipt({
					status: "canceled",
					total_shares: 12,
					fill_price: 0.5,
					filled_size_usdc: 6,
          attributes: mode === "paper" ? { sizeMatched: 12 } : { realizedFillSource: "clob_associated_trades", sizeMatched: 12 },
				}),
			})
			.mockResolvedValueOnce({
				found: receipt({
					status: "canceled",
					total_shares: 12,
					fill_price: 0.75,
					filled_size_usdc: 9,
          attributes: mode === "paper" ? { sizeMatched: 12 } : { realizedFillSource: "clob_associated_trades", sizeMatched: 12 },
				}),
			});
		const before = structuredClone(prior);
		const h = harness([prior], get);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
    expect(prior).toEqual(before);
    expect(h.deps.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: "verified_cumulative_cost_regression", reconcile_stage: "validate_cumulative_cost" }),
      expect.any(String),
    );
		expect(h.markSynced).toHaveBeenCalledWith(["coid-1"]);
		expect(h.markReconcileAttempted).toHaveBeenCalledWith(["coid-1"]);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledOnce();
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				total_shares: 12,
				fill_price: 0.75,
				filled_size_usdc: 9,
        realized_fill_source: mode === "paper" ? "paper_order_receipt" : "clob_associated_trades",
				final_order_observation: expect.objectContaining({
					filled_size_usdc: 9,
				}),
			}),
		);
		expect(h.place).not.toHaveBeenCalled();
	});

  it.each([
    ["live", "estimated"],
    ["paper", "estimated"],
    ["paper", "data_api_activity_position"],
  ] as const)("allows authoritative %s receipts to replace %s", async (mode, source) => {
		const h = harness(
			[
				row({
          mode,
					order_id: "venue-1",
					status: "partial",
					executed_shares: 10,
					attributes: {
						size_usdc: 8,
						filled_size_usdc: 8,
						realized_fill_source: source,
            submitted_at: NOW.toISOString(),
					},
				}),
			],
			vi.fn(async () => ({
				found: receipt({
					status: "canceled",
					total_shares: 12,
					fill_price: 0.5,
					filled_size_usdc: 6,
          attributes: mode === "paper" ? { sizeMatched: 12 } : { realizedFillSource: "clob_associated_trades", sizeMatched: 12 },
				}),
			})),
		);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				total_shares: 12,
				fill_price: 0.5,
				filled_size_usdc: 6,
        realized_fill_source: mode === "paper" ? "paper_order_receipt" : "clob_associated_trades",
				final_order_observation: expect.objectContaining({
					filled_size_usdc: 6,
				}),
			}),
		);
		expect(h.place).not.toHaveBeenCalled();
	});

	it("rotates thrown reads and continues independent rows, without fabricating freshness", async () => {
		const get = vi
			.fn()
			.mockRejectedValueOnce(new Error("upstream timeout"))
			.mockResolvedValueOnce({ found: receipt({ order_id: "venue-2" }) });
		const h = harness(
			[
				row({ order_id: "venue-1" }),
				row({
					client_order_id: "coid-2",
					order_id: "venue-2",
      status: "error",
				}),
			],
			get,
		);
		await runReconcileOnce(h.deps);
		expect(h.markReconcileAttempted).toHaveBeenCalledWith(["coid-1", "coid-2"]);
		expect(h.markSynced).toHaveBeenCalledWith(["coid-2"]);
		expect(h.updateStatus).toHaveBeenCalledTimes(1);
		expect(h.place).not.toHaveBeenCalled();
	});
	it("rejects an authenticated response for a different order identity", async () => {
		const h = harness(
			[row({ order_id: "venue-other" })],
			vi.fn(async () => ({ found: receipt() })),
		);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(h.markReconcileAttempted).toHaveBeenCalled();
    });
  });


describe("known-order failure boundary diagnostics", () => {
  const sentinel = "SQL_PARAMS_SECRET_SENTINEL";
  function databaseFailure(code: string) {
    return new Error(sentinel, {
      cause: Object.assign(new Error(sentinel), { name: "PostgresError", code }),
    });
  }

  it.each(["live", "paper", "unexpected"] as const)(
    "correlates nested read failures without changing %s dispatch or freshness",
    async (mode) => {
      const first = row({ order_id: "venue-1", mode: mode as LedgerRow["mode"] });
      const before = structuredClone(first);
      const h = harness([
        first,
        row({ client_order_id: "coid-2", order_id: "venue-2" }),
      ], vi.fn().mockRejectedValueOnce(databaseFailure("53300"))
        .mockResolvedValueOnce({ found: receipt({ order_id: "venue-2" }) }));
      await runReconcileOnce(h.deps);
      expect(h.getOrder).toHaveBeenNthCalledWith(1, "acct-1", "venue-1", mode);
      expect(h.leaf.error).toHaveBeenCalledWith({
        event: "poly.mirror.reconcile.tick_error",
        errorCode: "reconcile_row_error",
        client_order_id: "coid-1", order_id: "venue-1",
        billing_account_id: "acct-1", mode: mode === "unexpected" ? "unknown" : mode,
        reconcile_stage: "executor_order_read",
        err_class: "Error", err_code: undefined,
        cause_class: "PostgresError", cause_code: "53300",
      }, "reconciler: row processing failed");
      expect(JSON.stringify(h.leaf.error.mock.calls)).not.toContain(sentinel);
      expect(first).toEqual(before);
      expect(h.updateStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ client_order_id: "coid-2" }));
      expect(h.markReconcileAttempted).toHaveBeenCalledExactlyOnceWith(["coid-1", "coid-2"]);
      expect(h.markSynced).toHaveBeenCalledExactlyOnceWith(["coid-2"]);
      expect(h.place).not.toHaveBeenCalled();
    },
  );

  it.each([null, { found: receipt({ order_id: "wrong" }) }])(
    "classifies invalid response %s and continues later rows", async (invalid) => {
      const h = harness([
        row({ order_id: "venue-1" }),
        row({ client_order_id: "coid-2", order_id: "venue-2" }),
      ], vi.fn().mockResolvedValueOnce(invalid)
        .mockResolvedValueOnce({ found: receipt({ order_id: "venue-2" }) }));
      await runReconcileOnce(h.deps);
      expect(h.leaf.error).toHaveBeenCalledWith(expect.objectContaining({
        reconcile_stage: "validate_order_response", errorCode: "reconcile_row_error",
      }), "reconciler: row processing failed");
      expect(h.updateStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ client_order_id: "coid-2" }));
      expect(h.markSynced).toHaveBeenCalledExactlyOnceWith(["coid-2"]);
      expect(h.markReconcileAttempted).toHaveBeenCalledExactlyOnceWith(["coid-1", "coid-2"]);
      expect(h.place).not.toHaveBeenCalled();
    },
  );

  it.each([
    "prepare_status_update", "persist_status", "notify_order_changed",
    "record_update_metric", "log_status_updated",
  ] as const)("reports %s while preserving committed writes and continuation", async (stage) => {
    const first = row({ order_id: "venue-1", mode: "paper" });
    const before = structuredClone(first);
    const h = harness([first, row({ client_order_id: "coid-2", order_id: "venue-2" })],
      vi.fn().mockResolvedValueOnce({ found: receipt() })
        .mockResolvedValueOnce({ found: receipt({ order_id: "venue-2" }) }));
    const committed: string[] = [];
    h.updateStatus.mockImplementation(async (...args: unknown[]) => {
      committed.push((args[0] as { client_order_id: string }).client_order_id);
    });
    const callback = vi.fn();
    h.deps.onOrderChanged = callback;
    const fail = () => { throw databaseFailure("23514"); };
    if (stage === "prepare_status_update") h.deps.clock = vi.fn().mockImplementationOnce(fail).mockReturnValue(NOW);
    if (stage === "persist_status") h.updateStatus.mockRejectedValueOnce(databaseFailure("23514"));
    if (stage === "notify_order_changed") callback.mockImplementationOnce(fail);
    if (stage === "record_update_metric") vi.mocked(h.deps.metrics.incr).mockImplementationOnce(fail);
    // task.1791071195: the first info call of a tick is now the list_open line; the failure targets the second (log_status_updated).
    if (stage === "log_status_updated") h.leaf.info.mockImplementationOnce(() => undefined).mockImplementationOnce(fail);
    await runReconcileOnce(h.deps);
    const postWrite = stage !== "prepare_status_update" && stage !== "persist_status";
    expect(committed).toEqual(postWrite ? ["coid-1", "coid-2"] : ["coid-2"]);
    expect(h.updateStatus).toHaveBeenCalledTimes(stage === "prepare_status_update" ? 1 : 2);
    expect(callback).toHaveBeenCalledTimes(postWrite ? 2 : 1);
    if (!postWrite) expect(callback).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ client_order_id: "coid-2" }), { status: "filled" });
    expect(h.leaf.error).toHaveBeenCalledExactlyOnceWith({
      event: "poly.mirror.reconcile.tick_error", errorCode: "reconcile_row_error",
      client_order_id: "coid-1", order_id: "venue-1", billing_account_id: "acct-1", mode: "paper",
      reconcile_stage: stage, err_class: "Error", err_code: undefined,
      cause_class: "PostgresError", cause_code: "23514",
    }, "reconciler: row processing failed");
    expect(JSON.stringify(h.leaf.error.mock.calls)).not.toContain(sentinel);
    expect(first).toEqual(before);
    expect(h.markReconcileAttempted).toHaveBeenCalledExactlyOnceWith(["coid-1", "coid-2"]);
    expect(h.markSynced).toHaveBeenCalledExactlyOnceWith(["coid-1", "coid-2"]);
    expect(h.place).not.toHaveBeenCalled();
    expect(h.deps.metrics.incr).toHaveBeenCalledWith(ORDER_RECONCILER_METRICS.errorsTotal, {});
  });

  describe("bug.5050 account gate", () => {
    const noWallet = () =>
      Object.assign(new Error("no active trading wallet for billingAccountId=acct-1"), {
        name: "PolyTradeExecutorError", code: "not_authorized", reason: "no_connection",
      });

    it("logs one account_unavailable line and zero row errors for a wallet-less account", async () => {
      const get = vi.fn(async (acct: string, orderId: string) => {
        if (acct === "acct-1") throw noWallet();
        return { found: receipt({ order_id: orderId }) };
      });
      const h = harness([
        row({ client_order_id: "a1", order_id: "v1" }),
        row({ client_order_id: "a2", order_id: "v2" }),
        row({ client_order_id: "a3", order_id: "v3" }),
        row({ client_order_id: "b1", order_id: "v4", billing_account_id: "acct-2" }),
      ], get);
      await runReconcileOnce(h.deps);
      expect(h.leaf.error).not.toHaveBeenCalled();
      expect(h.leaf.warn).toHaveBeenCalledExactlyOnceWith({
        event: "poly.mirror.reconcile.account_unavailable",
        billing_account_id: "acct-1", mode: "live", reason: "no_connection", row_count: 3,
      }, expect.any(String));
      // Executor probed once for the wallet-less account; healthy account still reconciled.
      expect(get.mock.calls.filter(([a]) => a === "acct-1")).toHaveLength(1);
      expect(h.updateStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ client_order_id: "b1" }));
      expect(h.markSynced).toHaveBeenCalledExactlyOnceWith(["b1"]);
      expect(h.markReconcileAttempted).toHaveBeenCalledExactlyOnceWith(["a1", "a2", "a3", "b1"]);
      expect(h.place).not.toHaveBeenCalled();
    });

    it("leaves a proven-walletless account out of the next lists until the wait ends, then probes it again", async () => {
      const get = vi.fn(async (acct: string, orderId: string) => {
        if (acct === "acct-1") throw noWallet();
        return { found: receipt({ order_id: orderId }) };
      });
      const h = harness([row({ client_order_id: "a1", order_id: "v1" })], get);
      // Like the real read: rows of an excluded account are not returned.
      const list = vi.fn(async (opts?: { excludeAccounts?: Array<{ billingAccountId: string; mode: string }> }) =>
        opts?.excludeAccounts?.some((a) => a.billingAccountId === "acct-1" && a.mode === "live")
          ? []
          : [row({ client_order_id: "a1", order_id: "v1" })]);
      (h.deps.ledger as unknown as { listOpenOrPending: typeof list }).listOpenOrPending = list;
      let nowMs = NOW.getTime();
      h.deps.clock = () => new Date(nowMs);
      const state = new Map<string, { until: number; billingAccountId: string; mode: string }>();

      await runReconcileOnce(h.deps, "t1", state);
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ excludeAccounts: [] }));
      expect(state.get("acct-1:live")).toEqual({
        until: NOW.getTime() + ACCOUNT_UNAVAILABLE_EXCLUDE_MS, billingAccountId: "acct-1", mode: "live",
      });

      nowMs += ACCOUNT_UNAVAILABLE_EXCLUDE_MS - 1;
      await runReconcileOnce(h.deps, "t2", state);
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({
        excludeAccounts: [{ billingAccountId: "acct-1", mode: "live" }],
      }));
      expect(h.leaf.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: "poly.mirror.reconcile.list_open", excluded_accounts: 1 }),
        expect.any(String),
      );

      nowMs += 1;
      await runReconcileOnce(h.deps, "t3", state);
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ excludeAccounts: [] }));
      // Skipped rows never settled: no status write, no reservation release.
      expect(h.updateStatus).not.toHaveBeenCalled();
    });

    it("keeps healthy accounts silent and still logs per-row errors with the executor reason", async () => {
      const denied = Object.assign(new Error("denied"), {
        name: "PolyTradeExecutorError", code: "not_authorized", reason: "trading_not_ready",
      });
      const h = harness([row({ order_id: "venue-1" })], vi.fn().mockRejectedValueOnce(denied));
      await runReconcileOnce(h.deps);
      expect(h.leaf.warn).not.toHaveBeenCalled();
      expect(h.leaf.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        errorCode: "reconcile_row_error", err_code: "not_authorized", err_reason: "trading_not_ready",
      }), "reconciler: row processing failed");
    });
  });

  describe("bug.5378 zero-fill paper receipt guard", () => {
    it("skips updateStatus across repeated ticks for 0-fill resting paper orders", async () => {
      const openRow = row({
        mode: "paper",
        order_id: "paper-1",
        status: "open",
        executed_shares: 0,
        attributes: { size_usdc: 5, filled_size_usdc: 0 },
      });
      const get = vi.fn(async () => ({
        found: receipt({
          order_id: "paper-1",
          status: "open",
          filled_size_usdc: 0,
          total_shares: 0,
          fill_price: undefined,
          attributes: {},
        }),
      }));
      const h = harness([openRow], get);
      await runReconcileOnce(h.deps);
      await runReconcileOnce(h.deps);
      expect(h.updateStatus).not.toHaveBeenCalled();
      expect(h.markSynced).toHaveBeenCalledTimes(2);
    });

    it.each([
      { label: "zero cost with positive shares", total_shares: 5, filled_size_usdc: 0, fill_price: 0.5 },
      { label: "zero shares with positive cost", total_shares: 0, filled_size_usdc: 5, fill_price: 0.5 },
      { label: "missing price", total_shares: 5, filled_size_usdc: 2.5, fill_price: undefined },
      { label: "NaN shares and zero cost", total_shares: Number.NaN, filled_size_usdc: 0, fill_price: 0.5 },
    ])("omits paper_order_receipt for incomplete fill receipt ($label)", async ({ total_shares, filled_size_usdc, fill_price }) => {
      const openRow = row({
        mode: "paper",
        order_id: "paper-incomplete",
        status: "open",
        executed_shares: 0,
        attributes: { size_usdc: 5, filled_size_usdc: 0 },
      });
      const h = harness(
        [openRow],
        vi.fn(async () => ({
          found: receipt({
            order_id: "paper-incomplete",
            status: "open",
            total_shares,
            filled_size_usdc,
            fill_price,
            attributes: {},
          }),
        })),
      );
      await runReconcileOnce(h.deps);
      if (filled_size_usdc === 0) {
        expect(h.updateStatus).not.toHaveBeenCalled();
      } else {
        expect(h.updateStatus).toHaveBeenCalledOnce();
        const arg = h.updateStatus.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(arg.realized_fill_source).toBeUndefined();
      }
    });

    it.each(["partial", "filled"] as const)(
      "persists paper_order_receipt for positive %s paper fills",
      async (nextStatus) => {
        const shares = nextStatus === "partial" ? 4 : 10;
        const cost = nextStatus === "partial" ? 2 : 5;
        const h = harness(
          [
            row({
              mode: "paper",
              order_id: "paper-fill",
              status: "open",
              executed_shares: 0,
              attributes: { size_usdc: 5, filled_size_usdc: 0 },
            }),
          ],
          vi.fn(async () => ({
            found: receipt({
              order_id: "paper-fill",
              status: nextStatus,
              total_shares: shares,
              fill_price: 0.5,
              filled_size_usdc: cost,
              attributes: {},
            }),
          })),
        );
        await runReconcileOnce(h.deps);
        expect(h.updateStatus).toHaveBeenCalledOnce();
        expect(h.updateStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            status: nextStatus,
            total_shares: shares,
            fill_price: 0.5,
            filled_size_usdc: cost,
            realized_fill_source: "paper_order_receipt",
          }),
        );
      },
    );

    it("persists final_order_observation on 0-fill paper cancel without realized_fill_source", async () => {
      const h = harness(
        [
          row({
            mode: "paper",
            order_id: "paper-cancel-0",
            status: "open",
            executed_shares: 0,
            attributes: { size_usdc: 5, filled_size_usdc: 0 },
          }),
        ],
        vi.fn(async () => ({
          found: receipt({
            order_id: "paper-cancel-0",
            status: "canceled",
            total_shares: 0,
            fill_price: undefined,
            filled_size_usdc: 0,
            attributes: {},
          }),
        })),
      );
      await runReconcileOnce(h.deps);
      expect(h.updateStatus).toHaveBeenCalledOnce();
      const arg = h.updateStatus.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(arg.status).toBe("canceled");
      expect(arg.realized_fill_source).toBeUndefined();
      expect(arg.final_order_observation).toEqual(
        expect.objectContaining({
          status: "canceled",
          filled_size_usdc: 0,
          fill_evidence: "paper_order_receipt",
        }),
      );
    });

    it("preserves live clob_associated_trades source unchanged", async () => {
      const h = harness(
        [
          row({
            mode: "live",
            order_id: "live-1",
            status: "open",
            executed_shares: 0,
            attributes: { size_usdc: 5, filled_size_usdc: 0 },
          }),
        ],
        vi.fn(async () => ({
          found: receipt({
            order_id: "live-1",
            status: "partial",
            total_shares: 4,
            fill_price: 0.5,
            filled_size_usdc: 2,
            attributes: { realizedFillSource: "clob_associated_trades" },
          }),
        })),
      );
      await runReconcileOnce(h.deps);
      expect(h.updateStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          realized_fill_source: "clob_associated_trades",
        }),
      );
    });
  });
});
