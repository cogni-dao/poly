// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/agent-tools/account-read-tool`
 * Purpose: The internal-agent transport for the WHOLE account-read capability
 *   plane. One runner dispatches any catalog operation through
 *   `executeAccountRead` and renders the outcome into one stable envelope.
 * Scope: Transport only. Holds no query and no authorization, and names no
 *   individual operation: the catalog, the input schemas and the handler
 *   bindings all arrive from the descriptors and the injected registry.
 * Invariants:
 *   - ENVELOPE_IS_THE_CONTRACT — every return is the same flat envelope. An
 *     operation's own response passes through `data` unchanged, so adding or
 *     revising a capability needs no edit here.
 *   - CATALOG_IS_GENERATED — the listing is projected from
 *     `POLY_ACCOUNT_READ_OPERATIONS`; it cannot drift from what executes.
 *   - SAME_INPUT_AS_REST — every published read is a GET whose input is its
 *     query string, so number and boolean arguments are rendered as strings
 *     before the descriptor parses them. Same principal, same input, same
 *     answer on either transport (PRINCIPAL_CARRIES_PRIVILEGE).
 *   - ACCOUNT_IS_NEVER_ASKED_FOR — the catalog lists the accounts the principal
 *     can read, and an omitted `billing_account_id` is filled in when there is
 *     exactly one. No path tells the model to get an account id from a person.
 *   - FAIL_CLOSED_NON_DISCLOSING — denial and absence render as one reason.
 *   - NO_FABRICATED_VALUES — a non-ok envelope carries no `data`; a result over
 *     the byte limit is refused with an outline, never cut short.
 *   - NEVER_THROWS — a fault becomes a typed `unavailable`, so one failed read
 *     cannot end the agent's run.
 * Side-effects: IO (Postgres through the capability plane), logging.
 * Links: task.1791071039, story.5006, capability-plane-contract
 * @public
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import {
  POLY_ACCOUNT_READ_ENVELOPE_VERSION,
  POLY_ACCOUNT_READ_MAX_DATA_BYTES,
  type PolyAccountReadToolInput,
  type PolyAccountReadToolOutput,
  type PolyAccountReadToolReason,
} from "@cogni/poly-graphs";
import {
  ACCOUNT_READ_SCOPE,
  type AccountReadOperation,
  POLY_ACCOUNT_READ_OPERATIONS,
  type PolyAccountReadOperation,
  type PolyAccountReadOperationId,
} from "@cogni/poly-node-contracts";

import { resolveSubjectAccountId } from "@/features/agent-grants/authorization";
import {
  type ExecuteAccountReadArgs,
  executeAccountRead,
} from "@/features/capability-plane";
import { projectSchema } from "@/features/capability-plane/discovery";
import type { RequestContext } from "@/shared/observability";

type OperationOf<TId extends PolyAccountReadOperationId> = Extract<
  PolyAccountReadOperation,
  { id: TId }
>;

/** What one operation needs beyond the transport: its event and its handler. */
export type AccountReadToolBinding<
  TOperation extends AccountReadOperation = AccountReadOperation,
> = Omit<
  ExecuteAccountReadArgs<TOperation>,
  "db" | "ctx" | "principalId" | "rawInput" | "operation"
>;

/**
 * One binding factory per catalog id, each typed against its own descriptor.
 * Keyed by the id union, so a capability cannot be published without also
 * being reachable by the agent, and a handler cannot sit under the wrong id.
 * Factories run per call: request-local state is never shared between calls.
 */
export type AccountReadToolBindings = {
  readonly [TId in PolyAccountReadOperationId]: () => AccountReadToolBinding<
    OperationOf<TId>
  >;
};

export type PolyAccountReadToolDeps = {
  /** App-role handle. Never the service handle (NO_PRIVILEGED_TRANSPORT). */
  readonly db: Database;
  /** The run's principal, from the request scope. Never from tool arguments. */
  readonly principalId: string;
  /** Request-scoped logger + correlation ids for the terminal event. */
  readonly ctx: RequestContext;
  readonly bindings: AccountReadToolBindings;
};

const MESSAGES: Record<PolyAccountReadToolReason, string> = {
  unknown_operation:
    "That operation id is not in the catalog. Pick an id from `operations` exactly as written. Call with no arguments to see each input schema.",
  invalid_input:
    "The operation rejected its input. Compare your `input` with `input_schema` and call again.",
  no_readable_account:
    "Nothing was readable for this input. The account may not have granted you access, or no such saved fact exists. Call with no arguments to see the accounts you can read. Report no numbers.",
  source_unavailable:
    "The source behind this operation did not answer. This says nothing about the data. Try again later and report no numbers.",
  read_failed:
    "The read failed inside Poly. This says nothing about the data. Say the read failed and report no numbers.",
  too_large:
    "The result is over the size limit. Narrow the operation's own window or limit, or pass `select` with paths from `outline`. A path through a list applies to every item.",
};

const MAX_MESSAGE_CHARS = 1_200;
const MAX_OUTLINE_KEYS = 40;

function findOperation(id: string): PolyAccountReadOperation | undefined {
  return POLY_ACCOUNT_READ_OPERATIONS.find((operation) => operation.id === id);
}

/**
 * CATALOG_FITS_A_CONTEXT: the projected schemas carry long date and uuid
 * regular expressions beside a `format` that already says the same. Those are
 * dropped. A `pattern` with no `format` (a wallet address, an algorithm id) is
 * a real input rule and stays. On 2026-12-18 the catalog was 16.5 KB and one
 * run read it five times.
 */
function slimSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(slimSchema);
  if (schema === null || typeof schema !== "object") return schema;
  const hasFormat = "format" in schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema") continue;
    if (key === "pattern" && hasFormat) continue;
    out[key] = slimSchema(value);
  }
  return out;
}

function inputSchemaOf(operation: PolyAccountReadOperation): unknown {
  const schema = projectSchema(operation.input);
  return schema === undefined ? undefined : slimSchema(schema);
}

function catalog(options?: {
  readonly schemas: boolean;
}): NonNullable<PolyAccountReadToolOutput["operations"]> {
  return POLY_ACCOUNT_READ_OPERATIONS.map((operation) => {
    const inputSchema =
      options?.schemas === false ? undefined : inputSchemaOf(operation);
    return {
      id: operation.id,
      summary: operation.summary,
      ...(inputSchema === undefined ? {} : { input_schema: inputSchema }),
    };
  });
}

/** SAME_INPUT_AS_REST: scalars travel as strings, exactly as a query string. */
function asQueryInput(
  input: Record<string, unknown> | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (value === null || value === undefined) continue;
    out[key] =
      typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : value;
  }
  return out;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

type SelectTree = Map<string, SelectTree | null>;

export function selectTree(paths: readonly string[]): SelectTree {
  const root: SelectTree = new Map();
  for (const path of paths) {
    const segments = path.split(".").filter((segment) => segment.length > 0);
    let node = root;
    segments.forEach((segment, index) => {
      const last = index === segments.length - 1;
      const existing = node.get(segment);
      if (last) {
        node.set(segment, null);
        return;
      }
      // A shorter path already keeps this whole subtree.
      if (existing === null) return;
      const next: SelectTree = existing ?? new Map();
      node.set(segment, next);
      node = next;
    });
  }
  return root;
}

function markLeaves(tree: SelectTree, prefix: string, matched: Set<string>) {
  for (const [key, subtree] of tree) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (subtree === null) matched.add(path);
    else markLeaves(subtree, path, matched);
  }
}

/** Keep only the selected paths. A list is projected item by item. */
export function project(
  value: unknown,
  tree: SelectTree,
  prefix: string,
  matched: Set<string>
): unknown {
  if (Array.isArray(value)) {
    // A path through a list that happens to be empty is still a valid path.
    if (value.length === 0) markLeaves(tree, prefix, matched);
    return value.map((item) => project(item, tree, prefix, matched));
  }
  if (value === null || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, subtree] of tree) {
    if (!Object.hasOwn(source, key)) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (subtree === null) {
      out[key] = source[key];
      matched.add(path);
      continue;
    }
    const child = project(source[key], subtree, path, matched);
    if (child !== undefined) out[key] = child;
  }
  return out;
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function outlineEntry(
  value: unknown
): NonNullable<PolyAccountReadToolOutput["outline"]>[string] {
  const first = Array.isArray(value) ? value[0] : value;
  const keys =
    first !== null && typeof first === "object" && !Array.isArray(first)
      ? Object.keys(first).slice(0, MAX_OUTLINE_KEYS)
      : undefined;
  return {
    type: typeName(value),
    bytes: jsonBytes(value),
    ...(Array.isArray(value) ? { items: value.length } : {}),
    ...(keys && keys.length > 0 ? { keys } : {}),
  };
}

export function outline(
  data: unknown
): NonNullable<PolyAccountReadToolOutput["outline"]> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { "(root)": outlineEntry(data) };
  }
  const out: NonNullable<PolyAccountReadToolOutput["outline"]> = {};
  for (const [key, value] of Object.entries(data).slice(0, MAX_OUTLINE_KEYS)) {
    out[key] = outlineEntry(value);
  }
  return out;
}

async function readableAccounts(
  deps: PolyAccountReadToolDeps
): Promise<string[] | null> {
  try {
    const subject = await withTenantScope(
      deps.db,
      userActor(toUserId(deps.principalId)),
      (tx) =>
        resolveSubjectAccountId(tx, {
          principalId: deps.principalId,
          requiredScope: ACCOUNT_READ_SCOPE,
        })
    );
    if (subject.kind === "resolved") return [subject.accountId];
    if (subject.kind === "ambiguous") return [...subject.accountIds];
    return [];
  } catch {
    return null;
  }
}

/**
 * Run one tool call. With no `operation` it returns the catalog and the
 * readable accounts; with one it runs that capability for the run's principal.
 */
export async function runPolyAccountReadTool(
  deps: PolyAccountReadToolDeps,
  input: PolyAccountReadToolInput
): Promise<PolyAccountReadToolOutput> {
  const envelope = (
    operation: string | null,
    rest: Omit<
      PolyAccountReadToolOutput,
      "envelope" | "operation" | "read_at"
    >
  ): PolyAccountReadToolOutput => ({
    envelope: POLY_ACCOUNT_READ_ENVELOPE_VERSION,
    operation,
    read_at: deps.ctx.clock.now(),
    ...rest,
  });
  const unavailable = (
    operation: string | null,
    reason: PolyAccountReadToolReason,
    rest: Partial<PolyAccountReadToolOutput> = {}
  ): PolyAccountReadToolOutput =>
    envelope(operation, {
      status: "unavailable",
      reason,
      message: MESSAGES[reason],
      ...rest,
    });

  if (!input.operation) {
    const accounts = await readableAccounts(deps);
    return envelope(null, {
      status: "ok",
      operations: catalog(),
      ...(accounts === null
        ? {
            message:
              "The account list could not be read. This says nothing about your access; call again.",
          }
        : { accounts }),
    });
  }

  const operation = findOperation(input.operation);
  if (!operation) {
    // Ids and summaries only: the full schemas come from the no-argument call.
    return unavailable(input.operation, "unknown_operation", {
      operations: catalog({ schemas: false }),
    });
  }

  // ACCOUNT_IS_NEVER_ASKED_FOR: an agent that can read one account need not
  // name it, and one that can read several is handed the list to choose from.
  const rawInput = asQueryInput(input.input);
  if (operation.accountFrom === "input" && !rawInput.billing_account_id) {
    const accounts = await readableAccounts(deps);
    if (accounts === null) return unavailable(operation.id, "read_failed");
    if (accounts.length === 0) {
      return unavailable(operation.id, "no_readable_account");
    }
    if (accounts.length > 1) {
      return unavailable(operation.id, "invalid_input", {
        message:
          "You can read more than one account. Put one id from `accounts` in `input.billing_account_id` and call again. Do not ask a person for it.",
        accounts,
      });
    }
    rawInput.billing_account_id = accounts[0];
  }

  let outcome: Awaited<ReturnType<typeof executeAccountRead>>;
  try {
    // The registry type pairs each id with its own descriptor; the lookup by a
    // runtime id is where that pairing has to be erased.
    const binding = (
      deps.bindings[operation.id] as () => unknown
    )() as AccountReadToolBinding;
    outcome = await executeAccountRead<AccountReadOperation>({
      ...binding,
      operation,
      db: deps.db,
      ctx: deps.ctx,
      principalId: deps.principalId,
      rawInput,
    });
  } catch {
    // The executor turns handler faults into `failed`, so reaching here means
    // the binding itself could not be built (a missing environment value).
    return unavailable(operation.id, "read_failed");
  }

  switch (outcome.status) {
    case "ok":
      break;
    case "invalid_input": {
      const inputSchema = inputSchemaOf(operation);
      return unavailable(operation.id, "invalid_input", {
        message: `${MESSAGES.invalid_input} ${outcome.message ?? ""}`
          .trim()
          .slice(0, MAX_MESSAGE_CHARS),
        ...(inputSchema === undefined ? {} : { input_schema: inputSchema }),
      });
    }
    case "denied":
    case "not_found":
      return unavailable(operation.id, "no_readable_account");
    case "unavailable":
      return unavailable(operation.id, "source_unavailable");
    default:
      return unavailable(operation.id, "read_failed");
  }

  const full: unknown = outcome.data;
  const bytes = jsonBytes(full);
  let data = full;
  let selected: string[] | undefined;
  if (input.select && input.select.length > 0) {
    const matched = new Set<string>();
    data = project(full, selectTree(input.select), "", matched);
    selected = [...matched].sort();
    if (selected.length === 0) {
      return unavailable(operation.id, "invalid_input", {
        message:
          "No `select` path matched the result. Pick paths from `outline`.",
        bytes,
        outline: outline(full),
      });
    }
  }

  if (jsonBytes(data) > POLY_ACCOUNT_READ_MAX_DATA_BYTES) {
    return unavailable(operation.id, "too_large", {
      bytes,
      outline: outline(full),
    });
  }

  return envelope(operation.id, {
    status: "ok",
    data,
    bytes,
    ...(selected ? { selected } : {}),
  });
}
