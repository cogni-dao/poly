// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/observability/logging/logger`
 * Purpose: Pino logger factory - JSON-only stdout emission.
 * Scope: Create configured pino loggers. Does not handle request-scoped logging.
 * Invariants: Always emits JSON to stdout; no worker transports; env label added by Alloy. Safe to call at module scope (no env validation).
 *   On lease deployments (LOKI_PUSH_URL injected by the operator, bug.5127) stdout is additionally teed to the in-process,
 *   fail-open Loki push sink — stdout emission is unchanged and the sink can never crash or block the app.
 * Side-effects: none
 * Notes: Use makeLogger for app logger; use makeNoopLogger for tests. Formatting via external pipe (pino-pretty).
 * Notes: Reads logging-specific env vars directly (NODE_ENV, PINO_LOG_LEVEL, SERVICE_NAME) without serverEnv() to avoid triggering full env validation at module load time.
 * Links: Initializes redaction paths via REDACT_PATHS; used by container and route handlers.
 * @public
 */

import type { Logger } from "pino";
import pino from "pino";

import { EVENT_NAMES } from "../events";
import {
  countStdoutWrites,
  processLogLineCounter,
  startLogLineHeartbeat,
} from "./log-line-counter";
import { getLokiPushStream } from "./loki-push-stream";
import { REDACT_PATHS } from "./redact";

export type { Logger } from "pino";

export function makeLogger(bindings?: Record<string, unknown>): Logger {
  const isVitest = process.env.VITEST === "true";
  const nodeEnv = process.env.NODE_ENV ?? "development";
  const configuredLevel = process.env.PINO_LOG_LEVEL ?? "info";
  const pinoLogLevel = ["trace", "debug", "info", "warn", "error"].includes(configuredLevel) ? configuredLevel : "info";
  const serviceName = process.env.SERVICE_NAME ?? "app";

  // Silence logs in test tooling (VITEST or NODE_ENV=test)
  const isTestTooling = isVitest || nodeEnv === "test";

  const config = {
    level: pinoLogLevel,
    enabled: !isTestTooling,
    // Stable base: bindings first, then reserved keys (prevents overwrite)
    // env label added by Alloy from DEPLOY_ENVIRONMENT, not in app logs
    base: { ...bindings, app: "cogni-template", service: serviceName },
    messageKey: "msg",
    timestamp: pino.stdTimeFunctions.isoTime, // RFC3339 format (matches Alloy stage.timestamp)
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
  };

  // Always emit JSON to stdout (fd 1)
  // Sync mode + zero buffering until proven stable (prevents delayed/missing logs under SSE)
  // Formatting happens externally (pipe to pino-pretty if desired)
  const stdout = countStdoutWrites(
    pino.destination({
      dest: 1,
      sync: true,
      minLength: 0,
    }),
    processLogLineCounter()
  );

  // Lease deployments only (bug.5127): when the operator injected LOKI_PUSH_URL,
  // tee every line to the in-process Loki push sink. Absent that env (k3s,
  // local, tests) this is exactly the historical single-destination logger.
  const lokiPush = getLokiPushStream();
  const destination = lokiPush
    ? pino.multistream(
        [
          { level: pinoLogLevel as pino.Level, stream: stdout },
          { level: pinoLogLevel as pino.Level, stream: lokiPush },
        ],
        { dedupe: false }
      )
    : stdout;
  const logger = pino(config, destination);
  // bug.5261: one heartbeat per process reports the cumulative stdout line count.
  // It writes through its own logger with fixed bindings (the first caller's route
  // and traceId must not label a process-wide line), built only when the timer
  // starts, and to the same destination as the app (lease pushes included).
  if (!isTestTooling) {
    startLogLineHeartbeat((snapshot) => {
      const heartbeat = pino(
        {
          ...config,
          base: { app: "cogni-template", service: serviceName, component: "log-line-counter" },
        },
        destination
      );
      heartbeat.info(
        { event: EVENT_NAMES.APP_LOG_LINE_COUNT, pid: process.pid, ...snapshot },
        "log line count"
      );
    });
  }
  return logger;
}

/**
 * For tests - pino with enabled:false (preserves type, silences output)
 */
export function makeNoopLogger(): Logger {
  return pino({ enabled: false });
}
