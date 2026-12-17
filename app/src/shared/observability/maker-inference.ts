// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Request-local, bounded inference evidence for the private maker terminal. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "pino";
import { EVENT_NAMES } from "@/shared/observability/events";
import { processSingleton } from "@/shared/util/process-singleton";

type InferenceEvidence = {
  stage: "completion" | "provider" | "stream" | "trace" | "adapter";
  adapter?: "grant" | "execution" | "run" | undefined;
  fields?: Record<string, string | boolean | null> | undefined;
  outcome: "success" | "error" | "observed";
  model?: string | undefined;
  durationMs?: number | undefined;
  tokensUsed?: number | undefined;
  providerCostUsd?: number | undefined;
  errorCode?: string | undefined;
  statusCode?: number | undefined;
  traceId?: string | undefined;
  traceOutcome?: "success" | "error" | "aborted" | "finalization_lost" | undefined;
};

export interface MakerInferenceSummary {
  calls: InferenceEvidence[];
  omitted: number;
}

const storage = processSingleton(
  "observability.maker-inference.als",
  () => new AsyncLocalStorage<MakerInferenceSummary>(),
  { persistent: true }
);

/** The route must await all graph work inside this scope before logging the summary. */
export function withMakerInferenceEvidence<T>(
  summary: MakerInferenceSummary,
  run: () => T
): T {
  return storage.run(summary, run);
}

/** Returns true only when the caller's routine log is included in the terminal. */
export function captureMakerInference(evidence: InferenceEvidence): boolean {
  const summary = storage.getStore();
  if (!summary) return false;
  if (summary.calls.length < 32) summary.calls.push(evidence);
  else summary.omitted++;
  return true;
}

/** Wrap only the published decorator's logger; all other log levels pass through. */
export function makerTraceLogger(log: Logger): Logger {
  return new Proxy(log, {
    get(target, property) {
      if (property === "info") {
        return (...args: unknown[]) => {
          const fields = args[0];
          if (fields && typeof fields === "object") {
            const event = fields as Record<string, unknown>;
            const created = event.event === EVENT_NAMES.LANGFUSE_TRACE_CREATED;
            const completed = event.event === EVENT_NAMES.LANGFUSE_TRACE_COMPLETED;
            const outcome = event.outcome;
            if ((created || completed) && typeof event.traceId === "string" &&
              (created || outcome === "success" || outcome === "error" || outcome === "aborted" || outcome === "finalization_lost") &&
              captureMakerInference({
                stage: "trace", outcome: created || outcome === "success" ? "success" : "error",
                traceId: event.traceId,
                ...(completed ? { traceOutcome: outcome as "success" | "error" | "aborted" | "finalization_lost" } : {})
              })) return;
          }
          Reflect.apply(target.info, target, args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

/** Capture only routine INFO from the three composed persistence adapters. */
export function makerAdapterLogger(log: Logger, adapter: "grant" | "execution" | "run"): Logger {
  return new Proxy(log, {
    get(target, property) {
      if (property === "info") {
        return (...args: unknown[]) => {
          const fields = args[0];
          if (storage.getStore() && fields && typeof fields === "object") {
            const captured: Record<string, string | boolean | null> = {};
            for (const key of ["requiredScope", "runId", "traceId", "ok", "errorCode", "status"]) {
              const value = (fields as Record<string, unknown>)[key];
              if (typeof value === "string") captured[key] = value.slice(0, 256);
              else if (typeof value === "boolean" || value === null) captured[key] = value;
            }
            captureMakerInference({ stage: "adapter", outcome: "observed", adapter, fields: captured });
            return;
          }
          Reflect.apply(target.info, target, args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}
