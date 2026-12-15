// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table/columns`
 * Purpose: TanStack column definitions for the dashboard markets aggregation
 *   table. The outer rows are market groups; the row-expansion cell renders a
 *   nested per-line + per-participant view via `meta.expandedContent`.
 * Scope: Pure column descriptors + inline cells. No fetching.
 * Invariants:
 *   - HEADER_OWNS_CONTROLS: every header renders via reui `DataGridColumnHeader`
 *     so sort + visibility live inside the column dropdown; no toolbar.
 *   - EXPAND_VIA_GRID_META: row expansion piggybacks the reui DataGrid's
 *     `meta.expandedContent` slot — one rendered colspan cell per expanded row
 *     hosts the nested per-line participant grid.
 *   - PIVOTED_PARTICIPANT_ROW: each participant row already carries primary +
 *     optional hedge legs + net (server-side pivot per
 *     market-exposure-service). The client never groups token legs itself.
 * Side-effects: none
 * @internal
 */

"use client";

import type {
  WalletExecutionMarketGroup,
  WalletExecutionMarketLeg,
  WalletExecutionMarketLine,
  WalletExecutionMarketParticipantRow,
} from "@cogni/poly-node-contracts";
import { type ColumnDef, createColumnHelper } from "@tanstack/react-table";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { Skeleton } from "@/components";
import { Badge } from "@/components/reui/badge";
import { DataGridColumnHeader } from "@/components/reui/data-grid/data-grid-column-header";
// eslint-disable-next-line no-restricted-imports -- pre-existing vendor import in app/, predates the kit-wrapper rule; tracked as follow-up
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/vendor/shadcn/table";
import { cn } from "@/shared/util/cn";
import { formatMarketUsd } from "./format";
import {
  formatSharesCell,
  formatStartsLabel,
  formatVwapCents,
  type MarketSlateRowStage,
  type MarketsTableRowGroup,
  summarizeGroupVwap,
  summarizeOurPosition,
} from "./mergeSlate";

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous TanStack column array
type AnyCol = ColumnDef<MarketsTableRowGroup, any>;

export type MarketsTableMeta = {
  nowMs?: number | null;
  mounted?: boolean;
};

const col = createColumnHelper<MarketsTableRowGroup>();

// Inner-table sub-header cells. Extracted to module-level consts so biome's
// `useSortedClasses` lint doesn't reorder them — biome only sorts inside
// `className=` attribute literals and `cn`/`clsx`/`cva` calls. Two variants
// (with and without the leading `border-l`) keep the leg-group boundary
// crisp through both header rows + body rows.
const SUB_HEAD_BASE =
  "h-7 px-2 text-right font-normal text-[11px] text-muted-foreground";
const SUB_HEAD_GROUP_LEAD = `border-l ${SUB_HEAD_BASE}`;
const GROUP_HEAD_BASE =
  "h-8 border-l px-2 text-center font-medium text-foreground";

const rightHeader = (node: ReactNode) => (
  <div className="flex w-full justify-end">{node}</div>
);

function formatUsd(value: number | null): string {
  return formatMarketUsd(value);
}

function formatSignedUsd(value: number | null): string {
  if (value === null) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${formatUsd(Math.abs(value))}`;
}

function formatPrice(value: number | null): string {
  if (value === null) return "—";
  return value.toFixed(3);
}

function formatShares(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function pnlClass(value: number | null): string {
  if (value === null) return "text-muted-foreground";
  if (value > 0) return "text-success";
  if (value < 0) return "text-destructive";
  return "text-muted-foreground";
}

/**
 * Best human-readable label for a market group. Prefer the server-hydrated
 * `eventTitle`, then a prettified `eventSlug`, then the first line's
 * `marketTitle`, then a literal placeholder. Slugs like
 * `nba-min-sas-2026-05-04` should never reach the user untouched.
 */
function groupLabel(group: WalletExecutionMarketGroup): string {
  return (
    group.eventTitle ??
    prettifyEventSlug(group.eventSlug, group.lines[0]?.marketTitle ?? "") ??
    group.lines[0]?.marketTitle ??
    group.eventSlug ??
    "Market"
  );
}

/**
 * Convert a polymarket event slug like `nba-min-sas-2026-05-04` to a
 * human-readable label like `NBA MIN SAS`. Mirrors the helper in
 * `positions-table/columns.tsx` (Links field below). Strips the trailing
 * date and any `-more-markets` suffix; uppercases ≤3-letter tokens (team
 * codes), otherwise title-cases. Returns null when the prettified label is
 * already a substring of the line's marketTitle (avoids double-display).
 */
function prettifyEventSlug(
  slug: string | null | undefined,
  marketTitle: string
): string | null {
  if (!slug) return null;
  const stripped = slug
    .replace(/-more-markets$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}(?=-|$)/, "")
    .replace(/-\d{4}$/, "");
  if (!stripped) return null;
  const label = stripped
    .split("-")
    .filter(Boolean)
    .map((w) =>
      w.length <= 3 ? w.toUpperCase() : (w[0] ?? "").toUpperCase() + w.slice(1)
    )
    .join(" ");
  if (!label) return null;
  if (marketTitle.toLowerCase().includes(label.toLowerCase())) return null;
  return label;
}

function polymarketEventUrl(eventSlug: string | null): string | null {
  if (!eventSlug) return null;
  return `https://polymarket.com/event/${eventSlug}`;
}

function polymarketMarketUrl(
  eventSlug: string | null,
  marketSlug: string | null
): string | null {
  if (eventSlug && marketSlug) {
    return `https://polymarket.com/event/${eventSlug}/${marketSlug}`;
  }
  if (marketSlug) return `https://polymarket.com/market/${marketSlug}`;
  return polymarketEventUrl(eventSlug);
}

function formatLiquidityCompact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}k`;
  return `$${Math.round(value)}`;
}

function stageBadgeSpec(
  stage: MarketSlateRowStage | undefined,
  status: WalletExecutionMarketGroup["status"]
): {
  label: string;
  variant: "success-light" | "warning-light" | "secondary" | "outline";
} {
  if (status === "closed") {
    return { label: "Closed", variant: "secondary" };
  }
  switch (stage) {
    case "quoting":
      return { label: "Quoting", variant: "success-light" };
    case "held":
      return { label: "Held", variant: "success-light" };
    case "prepared":
      return { label: "Prepared", variant: "warning-light" };
    case "eligible":
      return { label: "Eligible", variant: "outline" };
    default:
      return { label: "Live", variant: "success-light" };
  }
}

function formatResolvesLabel(
  resolvesAt: string | null | undefined,
  mounted: boolean
): string {
  if (!resolvesAt) return "—";
  const ms = Date.parse(resolvesAt);
  if (!Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  return mounted
    ? date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : `${date.toISOString().slice(0, 10)} ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
}

export function makeColumns(): AnyCol[] {
  return [
    col.display({
      id: "expand",
      header: () => <span className="sr-only">Expand</span>,
      enableSorting: false,
      enableHiding: false,
      size: 32,
      cell: ({ row }) =>
        row.getCanExpand() ? (
          <button
            type="button"
            aria-label={row.getIsExpanded() ? "Collapse market" : "Expand market"}
            onClick={(event) => {
              event.stopPropagation();
              row.toggleExpanded();
            }}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/40 hover:text-foreground"
          >
            {row.getIsExpanded() ? (
              <ChevronDown className="size-4" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-4" aria-hidden="true" />
            )}
          </button>
        ) : null,
      meta: {
        headerTitle: "",
        skeleton: <Skeleton className="size-4" />,
        // The reui DataGrid renders `meta.expandedContent` as a single colspan
        // cell when `row.getIsExpanded()`. Hosting it on this column keeps the
        // chevron + body co-located.
        expandedContent: (group: MarketsTableRowGroup) => (
          <MarketGroupExpandedBody group={group} />
        ),
      },
    }),
    col.accessor((row) => groupLabel(row), {
      id: "market",
      header: ({ column }) => (
        <DataGridColumnHeader column={column} title="Market" visibility />
      ),
      minSize: 220,
      cell: ({ row }) => {
        const group = row.original;
        const label = groupLabel(group);
        // Prefer the event-level URL; fall back to the first line's
        // market URL when the group has no event slug (single-market events).
        const href =
          polymarketEventUrl(group.eventSlug) ??
          polymarketMarketUrl(
            group.eventSlug,
            group.lines[0]?.marketSlug ?? null
          );
        const slate = group.slate;
        const metaParts: string[] = [];
        if (slate?.sport) {
          metaParts.push(
            slate.rank !== null ? `${slate.sport} · #${slate.rank}` : slate.sport
          );
        }
        if (group.marketCount > 0) {
          metaParts.push(
            `${group.marketCount} line${group.marketCount === 1 ? "" : "s"}`
          );
        } else if (
          slate &&
          (slate.spreadCents !== null || slate.liquidityUsd !== null)
        ) {
          metaParts.push(
            `${slate.spreadCents !== null ? `${slate.spreadCents.toFixed(1)}¢` : "—"} · ${formatLiquidityCompact(slate.liquidityUsd)}`
          );
        }
        return (
          <div className="flex flex-col gap-0.5">
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="font-medium text-sm underline-offset-4 hover:underline"
              >
                {label}
              </a>
            ) : (
              <span className="font-medium text-sm">{label}</span>
            )}
            {metaParts.length > 0 ? (
              <span className="font-mono text-muted-foreground text-xs tabular-nums">
                {metaParts.join(" · ")}
              </span>
            ) : null}
          </div>
        );
      },
      meta: {
        headerTitle: "Market",
        skeleton: <Skeleton className="h-3.5 w-40" />,
      },
    }),
    col.accessor((row) => row.slate?.stage ?? row.status, {
      id: "stage",
      header: ({ column }) => (
        <DataGridColumnHeader column={column} title="Stage" visibility />
      ),
      size: 95,
      cell: ({ row }) => {
        const spec = stageBadgeSpec(row.original.slate?.stage, row.original.status);
        return (
          <Badge variant={spec.variant} size="xs" className="font-mono">
            {spec.label}
          </Badge>
        );
      },
      meta: {
        headerTitle: "Stage",
        skeleton: <Skeleton className="h-4 w-16" />,
      },
    }),
    col.accessor(
      (row) => {
        const ts =
          row.status === "closed"
            ? (row.lines[0]?.resolvesAt ?? row.slate?.startsAt)
            : row.slate?.startsAt;
        if (!ts) return Number.POSITIVE_INFINITY;
        const ms = Date.parse(ts);
        return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
      },
      {
        id: "starts",
        header: ({ column }) => (
          <DataGridColumnHeader column={column} title="Starts" visibility />
        ),
        size: 130,
        cell: ({ row, table }) => {
          const meta = table.options.meta as MarketsTableMeta | undefined;
          const isClosed = row.original.status === "closed";
          return (
            <span
              className="whitespace-nowrap font-mono text-muted-foreground text-xs tabular-nums"
              suppressHydrationWarning
            >
              {isClosed
                ? formatResolvesLabel(
                    row.original.lines[0]?.resolvesAt ?? null,
                    meta?.mounted ?? false
                  )
                : formatStartsLabel(
                    row.original.slate?.startsAt ?? null,
                    meta?.nowMs ?? null,
                    meta?.mounted ?? false
                  )}
            </span>
          );
        },
        meta: {
          headerTitle: "Starts",
          skeleton: <Skeleton className="h-3.5 w-20" />,
        },
      }
    ),
    col.accessor((row) => summarizeOurPosition(row)?.shares ?? -1, {
      id: "size",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader column={column} title="Size" visibility />
        ),
      size: 85,
      cell: ({ row }) => {
        const shares = summarizeOurPosition(row.original)?.shares ?? null;
        return (
          <div className="whitespace-nowrap text-right font-mono text-xs tabular-nums">
            {formatSharesCell(shares)}
          </div>
        );
      },
      meta: {
        headerTitle: "Size",
        skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
      },
    }),
    col.accessor((row) => summarizeGroupVwap(row) ?? -1, {
      id: "vwap",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader column={column} title="VWAP" visibility />
        ),
      size: 80,
      cell: ({ row }) => {
        const vwap = summarizeGroupVwap(row.original);
        return (
          <div className="whitespace-nowrap text-right font-mono text-xs tabular-nums">
            {formatVwapCents(vwap)}
          </div>
        );
      },
      meta: {
        headerTitle: "VWAP",
        skeleton: <Skeleton className="ms-auto h-3.5 w-12" />,
      },
    }),
    col.accessor(
      (row) =>
        row.status === "closed" && row.ourGrossBuyNotionalUsdc > 0
          ? row.ourGrossBuyNotionalUsdc
          : row.ourEntryValueUsdc,
      {
        id: "ourEntry",
        header: ({ column }) =>
          rightHeader(
            <DataGridColumnHeader column={column} title="Our entry" visibility />
          ),
        size: 100,
        cell: (info) => (
          <div
            className="text-right text-sm tabular-nums"
            title="Σ BUY notional from fills (preserved after exit)"
          >
            {formatUsd(info.getValue())}
          </div>
        ),
        meta: {
          headerTitle: "Our entry",
          skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
        },
      }
    ),
    col.accessor((row) => row.ourValueUsdc, {
      id: "ourValue",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader column={column} title="Our value" visibility />
        ),
      size: 100,
      cell: (info) => (
        <div
          className="text-right text-sm tabular-nums"
          title="Current mark-to-market ($0 once exited)"
        >
          {formatUsd(info.getValue())}
        </div>
      ),
      meta: {
        headerTitle: "Our value",
        skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
      },
    }),
    col.accessor((row) => row.targetEntryValueUsdc, {
      id: "targetEntry",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader
            column={column}
            title="Target entry"
            visibility
          />
        ),
      size: 110,
      cell: (info) => (
        <div
          className="text-right text-muted-foreground text-sm tabular-nums"
          title="Σ BUY notional across all targets"
        >
          {formatUsd(info.getValue())}
        </div>
      ),
      meta: {
        headerTitle: "Target entry",
        skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
      },
    }),
    col.accessor((row) => row.targetValueUsdc, {
      id: "targetValue",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader
            column={column}
            title="Target value"
            visibility
          />
        ),
      size: 110,
      cell: (info) => (
        <div
          className="text-right text-muted-foreground text-sm tabular-nums"
          title="Current target mark-to-market"
        >
          {formatUsd(info.getValue())}
        </div>
      ),
      meta: {
        headerTitle: "Target value",
        skeleton: <Skeleton className="ms-auto h-3.5 w-14" />,
      },
    }),
    col.accessor((row) => row.status, {
      id: "status",
      header: ({ column }) => (
        <DataGridColumnHeader column={column} title="Status" visibility />
      ),
      size: 90,
      cell: (info) => {
        const status = info.getValue();
        return (
          <Badge
            variant={status === "live" ? "success" : "secondary"}
            size="xs"
          >
            {status === "live" ? "Live" : "Closed"}
          </Badge>
        );
      },
      meta: {
        headerTitle: "Status",
        skeleton: <Skeleton className="h-4 w-12" />,
      },
    }),
    col.accessor((row) => row.pnlUsd, {
      id: "pnl",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader column={column} title="P/L" visibility />
        ),
      size: 110,
      cell: (info) => {
        const v = info.getValue();
        return (
          <div className={cn("text-right text-sm tabular-nums", pnlClass(v))}>
            {formatSignedUsd(v)}
          </div>
        );
      },
      meta: {
        headerTitle: "P/L",
        skeleton: <Skeleton className="ms-auto h-3.5 w-16" />,
      },
    }),
    col.accessor((row) => row.hedgeCount, {
      id: "hedges",
      header: ({ column }) =>
        rightHeader(
          <DataGridColumnHeader column={column} title="Hedges" visibility />
        ),
      size: 90,
      cell: (info) => (
        <div className="text-right text-muted-foreground text-sm tabular-nums">
          {info.getValue()}
        </div>
      ),
      meta: {
        headerTitle: "Hedges",
        skeleton: <Skeleton className="ms-auto h-3.5 w-12" />,
      },
    }),
  ];
}

function MarketGroupExpandedBody({
  group,
}: {
  group: WalletExecutionMarketGroup;
}): ReactElement | null {
  if (group.lines.length === 0) return null;
  return (
    <div className="space-y-4 bg-muted/10 px-4 py-3">
      {group.lines.map((line) => (
        <MarketLineBlock
          key={line.conditionId}
          line={line}
          eventSlug={group.eventSlug}
        />
      ))}
    </div>
  );
}

function MarketLineBlock({
  line,
  eventSlug,
}: {
  line: WalletExecutionMarketLine;
  eventSlug: string | null;
}): ReactElement {
  const href = polymarketMarketUrl(eventSlug, line.marketSlug);
  const traderCount = line.participants.length;
  return (
    <div className="space-y-2">
      <div className="flex items-baseline gap-2">
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="min-w-0 truncate font-medium text-sm underline-offset-4 hover:underline"
          >
            {line.marketTitle}
          </a>
        ) : (
          <p className="min-w-0 truncate font-medium text-sm">
            {line.marketTitle}
          </p>
        )}
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
          {traderCount} trader{traderCount === 1 ? "" : "s"}
        </span>
      </div>
      <ParticipantsTable line={line} />
    </div>
  );
}

function ParticipantsTable({
  line,
}: {
  line: WalletExecutionMarketLine;
}): ReactElement {
  // Two-row thead: row 1 carries leg-group spans (Primary/Hedge/Net), row 2
  // carries the real per-column labels (Value/VWAP/P/L). `border-l`/`border-r`
  // on group cells visually delimit the leg sections; row 2 inherits them via
  // adjacent `border-l` to keep group boundaries crisp through both rows.
  return (
    <div className="overflow-hidden rounded-md border bg-background">
      <Table className="text-xs">
        <TableHeader>
          <TableRow className="bg-muted/40">
            <TableHead className="h-8 px-2 align-middle" rowSpan={2}>
              Trader
            </TableHead>
            <TableHead
              className={GROUP_HEAD_BASE}
              colSpan={3}
              aria-label="Primary leg"
            >
              Primary
            </TableHead>
            <TableHead
              className={GROUP_HEAD_BASE}
              colSpan={3}
              aria-label="Hedge leg"
            >
              Hedge
            </TableHead>
            <TableHead
              className={GROUP_HEAD_BASE}
              colSpan={2}
              aria-label="Net across legs"
            >
              Net
            </TableHead>
          </TableRow>
          <TableRow className="bg-muted/40">
            <TableHead className={SUB_HEAD_GROUP_LEAD}>Value</TableHead>
            <TableHead className={SUB_HEAD_BASE}>VWAP</TableHead>
            <TableHead className={SUB_HEAD_BASE}>P/L</TableHead>
            <TableHead className={SUB_HEAD_GROUP_LEAD}>Value</TableHead>
            <TableHead className={SUB_HEAD_BASE}>VWAP</TableHead>
            <TableHead className={SUB_HEAD_BASE}>P/L</TableHead>
            <TableHead className={SUB_HEAD_GROUP_LEAD}>Value</TableHead>
            <TableHead className={SUB_HEAD_BASE}>P/L</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {line.participants.map((participant) => (
            <ParticipantRow
              key={`${participant.walletAddress}:${participant.conditionId}`}
              participant={participant}
              comparisons={line.tokenComparisons?.filter(c => c.targetWallet === participant.walletAddress)}
            />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function ParticipantRow({
  participant,
  comparisons,
}: {
  participant: WalletExecutionMarketParticipantRow;
  comparisons?: WalletExecutionMarketGroup["lines"][number]["tokenComparisons"];
}): ReactElement {
  return (
    <TableRow>
      <TableCell className="py-1.5 align-top">
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-sm">
            {participant.side === "our_wallet"
              ? "Our wallet"
              : participant.label}
          </span>
          {comparisons?.map(c => <span className="text-xs text-muted-foreground" key={c.ourTokenId}>{c.relation === "same" ? "Same token" : c.relation === "opposite" ? "Opposite token" : "Comparison unavailable"}{" · "}{c.ourTokenId.slice(0, 10)}…</span>)}
          {comparisons?.filter(c => c.relation === "same" && c.oppositeTargetTokenIds?.length).map(c => <span className="text-xs text-muted-foreground" key={`opposite:${c.ourTokenId}`}>Opposite token{" · "}{c.oppositeTargetTokenIds?.join(", ")}</span>)}
          {(participant.legs ?? [participant.primary, participant.hedge]).filter((leg): leg is WalletExecutionMarketLeg => leg !== null).map(leg => (
            <span className="text-xs text-muted-foreground" key={leg.tokenId}>{leg.tokenId === participant.primary?.tokenId ? "Primary" : leg.tokenId === participant.hedge?.tokenId ? "Hedge" : "Additional"}{" · "}{leg.outcome}{" · "}{leg.tokenId}{" · "}{formatShares(leg.shares)} sh{" · "}{formatUsd(leg.currentValueUsdc)}</span>
          ))}
        </div>
      </TableCell>
      <LegTriple leg={participant.primary} />
      <LegTriple leg={participant.hedge} />
      <NetPair net={participant.net} />
    </TableRow>
  );
}

function LegTriple({
  leg,
}: {
  leg: WalletExecutionMarketLeg | null;
}): ReactElement {
  if (leg === null) {
    return (
      <>
        <TableCell className="border-l py-1.5 text-right text-muted-foreground tabular-nums">
          —
        </TableCell>
        <TableCell className="py-1.5 text-right text-muted-foreground tabular-nums">
          —
        </TableCell>
        <TableCell className="py-1.5 text-right text-muted-foreground tabular-nums">
          —
        </TableCell>
      </>
    );
  }
  return (
    <>
      <TableCell className="border-l py-1.5 text-right tabular-nums">
        <span className="block text-xs text-muted-foreground">{leg.outcome}</span>
        {formatUsd(leg.currentValueUsdc)}
      </TableCell>
      <TableCell className="py-1.5 text-right text-muted-foreground tabular-nums">
        {formatPrice(leg.vwap)}
      </TableCell>
      <TableCell
        className={cn("py-1.5 text-right tabular-nums", pnlClass(leg.pnlUsdc))}
      >
        {leg.pnlUsdc !== null ? formatSignedUsd(leg.pnlUsdc) : leg.unrealizedPnlUsdc != null ? <><span className="block text-xs text-muted-foreground">Unrealized</span>{formatSignedUsd(leg.unrealizedPnlUsdc)}</> : "—"}
      </TableCell>
    </>
  );
}

function NetPair({
  net,
}: {
  net: WalletExecutionMarketParticipantRow["net"];
}): ReactElement {
  return (
    <>
      <TableCell className="border-l py-1.5 text-right font-medium tabular-nums">
        {formatUsd(net.currentValueUsdc)}
      </TableCell>
      <TableCell
        className={cn(
          "py-1.5 text-right font-medium tabular-nums",
          pnlClass(net.pnlUsdc)
        )}
      >
        {formatSignedUsd(net.pnlUsdc)}
      </TableCell>
    </>
  );
}
