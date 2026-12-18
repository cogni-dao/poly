// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/run-tool-limit`
 * Purpose: Pin the code-side write bound the autoresearch run relies on.
 * Scope: The wrapper alone, over a fake runtime.
 * Invariants: COUNT_SUCCESSES_ONLY; SLOT_RESERVED_BEFORE_THE_WRITE; REFUSAL_IS_A_TOOL_ERROR; A_RUN_ENDS.
 * Side-effects: none
 * Links: task.1791071039, bug.5192
 * @internal
 */

import type { BoundToolRuntime, ToolInvocationContext } from "@cogni/ai-core";
import { describe, expect, it, vi } from "vitest";

import {
  createRunToolBudget,
  limitToolSuccessesPerRun,
  RUN_TOOL_BUDGET_EXCEEDED,
  withFixedArgs,
  withFixedTag,
} from "@/bootstrap/ai/run-tool-limit";

const CTX: ToolInvocationContext = { runId: "run", toolCallId: "call" };

function runtime(exec: BoundToolRuntime["exec"]): BoundToolRuntime {
  return {
    id: "core__edo_hypothesize",
    effect: "state_change",
    exec,
  } as unknown as BoundToolRuntime;
}

describe("limitToolSuccessesPerRun", () => {
  it("lets one write land and refuses the next without calling the tool", async () => {
    const exec = vi.fn(async () => ({ id: "h1" }));
    const limited = limitToolSuccessesPerRun(runtime(exec), 1, "one per tick");

    await expect(limited.exec({ id: "h1" }, CTX)).resolves.toEqual({
      id: "h1",
    });
    await expect(limited.exec({ id: "h2" }, CTX)).rejects.toThrow(
      "one per tick"
    );
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("does not spend the budget on a write that failed", async () => {
    const exec = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce({ id: "h1" });
    const limited = limitToolSuccessesPerRun(runtime(exec), 1, "one per tick");

    await expect(limited.exec({}, CTX)).rejects.toThrow("denied");
    await expect(limited.exec({}, CTX)).resolves.toEqual({ id: "h1" });
    await expect(limited.exec({}, CTX)).rejects.toThrow("one per tick");
  });

  it("refuses the second of two writes made in the same model turn", async () => {
    let release: (value: unknown) => void = () => {};
    const exec = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const limited = limitToolSuccessesPerRun(runtime(exec), 1, "one per tick");

    const first = limited.exec({ id: "h1" }, CTX);
    const second = limited.exec({ id: "h2" }, CTX);
    await expect(second).rejects.toThrow("one per tick");
    release({ id: "h1" });
    await expect(first).resolves.toEqual({ id: "h1" });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("frees the slot when the write in flight fails", async () => {
    const exec = vi
      .fn()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce({ id: "h1" });
    const limited = limitToolSuccessesPerRun(runtime(exec), 1, "one per tick");

    await expect(limited.exec({}, CTX)).rejects.toThrow("denied");
    await expect(limited.exec({}, CTX)).resolves.toEqual({ id: "h1" });
  });

  it("keeps a separate count for each run and leaves the tool otherwise unchanged", async () => {
    const exec = vi.fn(async () => "ok");
    const base = runtime(exec);
    const first = limitToolSuccessesPerRun(base, 1, "one per tick");
    const second = limitToolSuccessesPerRun(base, 1, "one per tick");

    await first.exec({}, CTX);
    await expect(second.exec({}, CTX)).resolves.toBe("ok");
    expect(first.id).toBe(base.id);
    expect(first.effect).toBe(base.effect);
  });
});

describe("createRunToolBudget", () => {
  it("shares one budget across every tool of the run and refuses past it", async () => {
    const read = vi.fn(async () => "read");
    const search = vi.fn(async () => "search");
    const budget = createRunToolBudget({ max: 2, grace: 3, refusal: "stop" });
    const a = budget.wrap(runtime(read));
    const b = budget.wrap(runtime(search));

    await expect(a.exec({}, CTX)).resolves.toBe("read");
    await expect(b.exec({}, CTX)).resolves.toBe("search");
    await expect(a.exec({}, CTX)).rejects.toThrow("stop");
    await expect(b.exec({}, CTX)).rejects.toThrow("stop");
    expect(read).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(budget.signal.aborted).toBe(false);
  });

  it("counts a failed call, so a failing loop still ends", async () => {
    const exec = vi.fn(async () => {
      throw new Error("boom");
    });
    const budget = createRunToolBudget({ max: 1, grace: 0, refusal: "stop" });
    const tool = budget.wrap(runtime(exec));

    await expect(tool.exec({}, CTX)).rejects.toThrow("boom");
    await expect(tool.exec({}, CTX)).rejects.toThrow("stop");
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("aborts the run when the model keeps calling tools after the refusals", async () => {
    const exec = vi.fn(async () => "ok");
    const onTrip = vi.fn();
    const budget = createRunToolBudget({
      max: 1,
      grace: 2,
      refusal: "stop",
      onTrip,
    });
    const tool = budget.wrap(runtime(exec));

    await tool.exec({}, CTX);
    await expect(tool.exec({}, CTX)).rejects.toThrow("stop");
    await expect(tool.exec({}, CTX)).rejects.toThrow("stop");
    expect(budget.signal.aborted).toBe(false);
    await expect(tool.exec({}, CTX)).rejects.toThrow("stop");
    expect(budget.signal.aborted).toBe(true);
    expect((budget.signal.reason as Error).message).toBe(
      RUN_TOOL_BUDGET_EXCEEDED
    );
    expect(exec).toHaveBeenCalledTimes(1);
    // Reported once, however long the run keeps calling.
    await expect(tool.exec({}, CTX)).rejects.toThrow("stop");
    expect(onTrip).toHaveBeenCalledTimes(1);
    expect(onTrip).toHaveBeenCalledWith({ calls: 1, refused: 3 });
  });

  it("keeps a separate budget for each run", async () => {
    const exec = vi.fn(async () => "ok");
    const first = createRunToolBudget({ max: 1, grace: 0, refusal: "stop" });
    const second = createRunToolBudget({ max: 1, grace: 0, refusal: "stop" });

    await first.wrap(runtime(exec)).exec({}, CTX);
    await expect(second.wrap(runtime(exec)).exec({}, CTX)).resolves.toBe("ok");
  });
});

describe("withFixedArgs", () => {
  it("replaces an argument the node knows and keeps the rest", async () => {
    const exec = vi.fn(async () => "ok");
    const tool = withFixedArgs(runtime(exec), { domain: "strategy" });

    await tool.exec({ id: "h1", domain: "poly" }, CTX);

    expect(exec).toHaveBeenCalledWith({ id: "h1", domain: "strategy" }, CTX);
    expect(tool.id).toBe("core__edo_hypothesize");
  });
});

describe("withFixedTag", () => {
  it("adds the tag when the model sent none and keeps the other arguments", async () => {
    const exec = vi.fn(async () => "ok");
    const tool = withFixedTag(runtime(exec), "autoresearch");

    await tool.exec({ id: "h1", domain: "strategy" }, CTX);

    expect(exec).toHaveBeenCalledWith(
      { id: "h1", domain: "strategy", tags: ["autoresearch"] },
      CTX
    );
    expect(tool.id).toBe("core__edo_hypothesize");
  });

  it("keeps the model's tags and never repeats the fixed one", async () => {
    const exec = vi.fn(async () => "ok");
    const tool = withFixedTag(runtime(exec), "autoresearch");

    await tool.exec({ id: "h1", tags: ["maker", "autoresearch"] }, CTX);

    expect(exec).toHaveBeenCalledWith(
      { id: "h1", tags: ["maker", "autoresearch"] },
      CTX
    );
  });

  it("composes as the host wires it: domain and tag fixed, one write per run", async () => {
    const exec = vi.fn(async () => ({ id: "h1" }));
    const tool = limitToolSuccessesPerRun(
      withFixedTag(
        withFixedArgs(runtime(exec), { domain: "strategy" }),
        "autoresearch"
      ),
      1,
      "one per tick"
    );

    await tool.exec({ id: "h1", domain: "poly", tags: ["maker"] }, CTX);
    await expect(tool.exec({ id: "h2" }, CTX)).rejects.toThrow("one per tick");

    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(
      { id: "h1", domain: "strategy", tags: ["maker", "autoresearch"] },
      CTX
    );
  });
});
