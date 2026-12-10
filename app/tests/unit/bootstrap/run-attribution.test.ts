// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: `@tests/unit/bootstrap/run-attribution`
 * Purpose: A graph tool's write records the run's acting principal, never Poly's `actorUserId` (the subject); the run kind comes from the scope (task.0133).
 * Scope: `runAttribution` and `createWorkItemWriters` over a real execution scope. Only the store is stubbed.
 * @internal
 */
import { createWorkItemWriters } from "@cogni/work-items";
import { describe, expect, it, vi } from "vitest";
import {
  type ExecutionScope,
  getExecutionScope,
  runInScope,
} from "@/adapters/server/ai/execution-scope";
import { runAttribution } from "@/bootstrap/run-attribution";

const HUMAN = "10000000-0000-4000-a000-000000000001";
const AGENT = "20000000-0000-4000-a000-000000000002";
const base = {
  billing: { billingAccountId: "ba", virtualKeyId: "vk" },
  llmService: {},
  usageSource: "litellm",
} as unknown as ExecutionScope;

describe("run attribution (ACTING_PRINCIPAL_FOR_WRITES)", () => {
  it("never falls back to actorUserId: a run with no acting principal writes nothing", () => {
    const scope = {
      ...base,
      runId: "run-1",
      runKind: "user_immediate",
      actorUserId: HUMAN,
      subjectUserId: HUMAN,
    } as ExecutionScope;
    expect(() => runInScope(scope, () => runAttribution())).toThrow(
      /no acting principal/,
    );
  });

  it("records the principal as actor, the subject as requester and the run with its kind", () => {
    const scope = {
      ...base,
      runId: "run-1",
      runKind: "system_scheduled",
      actorUserId: HUMAN,
      subjectUserId: HUMAN,
      principalId: AGENT,
    } as ExecutionScope;
    expect(runInScope(scope, () => runAttribution())).toEqual({
      actor: AGENT,
      requestedBy: HUMAN,
      run: { id: "run-1", kind: "system_scheduled" },
    });
  });

  it("the container's work-item writer refuses a patch from a run with no principal, and patches as the principal otherwise", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const log = { info: vi.fn(), warn: vi.fn() };
    const writers = createWorkItemWriters({
      log,
      scope: getExecutionScope,
      traceId: () => undefined,
      store: () => ({ patch }),
      artifacts: () => undefined,
    });
    const scope = {
      ...base,
      runId: "run-1",
      runKind: "user_immediate",
      actorUserId: HUMAN,
      subjectUserId: HUMAN,
    } as ExecutionScope;
    expect(() =>
      runInScope(scope, () => writers.backlogWriter.attribution()),
    ).toThrow();
    const attribution = runInScope({ ...scope, principalId: AGENT }, () =>
      writers.backlogWriter.attribution(),
    );
    expect(attribution.actor).toBe(AGENT);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
