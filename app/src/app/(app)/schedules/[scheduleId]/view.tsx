// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Purpose: Helps a human decide whether a scheduled run needs attention. */
"use client";
import { presentScheduleRun } from "@cogni/scheduling/presentation";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import Link from "next/link";
import {
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components";
import { readSchedule, readScheduleRuns } from "../_api/readSchedule";
import { updateSchedule } from "../_api/updateSchedule";

export function ScheduleHistoryView({ scheduleId }: { scheduleId: string }) {
  const client = useQueryClient();
  const detail = useQuery({
    queryKey: ["schedule", scheduleId],
    queryFn: () => readSchedule(scheduleId),
  });
  const history = useInfiniteQuery({
    queryKey: ["schedule-runs", scheduleId],
    queryFn: ({ pageParam }) => readScheduleRuns(scheduleId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: detail.isSuccess,
    refetchInterval: 15_000,
  });
  const toggle = useMutation({
    mutationFn: updateSchedule,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["schedule", scheduleId] });
      void client.invalidateQueries({ queryKey: ["schedules"] });
    },
  });
  const schedule = detail.data;
  const runs = history.data?.pages.flatMap((page) => page.runs) ?? [];
  if (!schedule)
    return (
      <div className="p-6">
        <Link
          href="/schedules"
          className="inline-flex min-h-6 items-center text-sm underline"
        >
          All schedules
        </Link>
        <p role={detail.isError ? "alert" : "status"} className="my-4">
          {detail.error?.message ?? "Loading schedule…"}
        </p>
        {detail.isError && (
          <Button variant="outline" onClick={() => void detail.refetch()}>
            Try again
          </Button>
        )}
      </div>
    );
  const modelRef = schedule.input.modelRef;
  const model =
    modelRef && typeof modelRef === "object" && "modelId" in modelRef
      ? modelRef.modelId
      : schedule.input.model;
  const messages = Array.isArray(schedule.input.messages)
    ? schedule.input.messages
    : [];
  const prompt = messages
    .map((message) =>
      message && typeof message === "object" && "content" in message
        ? String(message.content)
        : ""
    )
    .filter(Boolean)
    .join("\n\n");
  return (
    <main className="mx-auto w-full min-w-0 max-w-5xl space-y-6 p-4 md:p-6">
      <Link
        href="/schedules"
        className="inline-flex min-h-6 items-center text-muted-foreground text-sm hover:underline"
      >
        ← All schedules
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="wrap-anywhere font-semibold text-2xl capitalize">
            {(schedule.graphId.split(":").pop() ?? schedule.graphId).replace(
              /[-_]/g,
              " "
            )}
          </h1>
          <p className="mt-2 text-muted-foreground text-sm">
            {schedule.cron} · {schedule.timezone}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Badge intent={schedule.enabled ? "default" : "secondary"}>
            {schedule.enabled ? "Active" : "Paused"}
          </Badge>
          <Button
            variant="outline"
            disabled={toggle.isPending}
            onClick={() =>
              toggle.mutate({
                id: scheduleId,
                data: { enabled: !schedule.enabled },
              })
            }
          >
            {toggle.isPending
              ? "Saving…"
              : schedule.enabled
                ? "Pause"
                : "Resume"}
          </Button>
        </div>
      </div>
      {toggle.isError && (
        <p role="alert" className="text-destructive text-sm">
          {toggle.error.message}
        </p>
      )}
      <details className="rounded-lg border p-4">
        <summary className="min-h-6 cursor-pointer font-medium">
          Instructions
        </summary>
        {typeof model === "string" && (
          <p className="mt-3 wrap-anywhere text-muted-foreground text-sm">
            Model · {model}
          </p>
        )}
        <p className="mt-3 whitespace-pre-wrap break-words text-sm">
          {prompt || "No text instructions"}
        </p>
      </details>
      <section aria-label="Run history" className="min-w-0">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="font-semibold text-lg">Run history</h2>
          <Button
            variant="ghost"
            disabled={history.isFetching}
            onClick={() => void history.refetch()}
          >
            Refresh
          </Button>
        </div>
        {history.isError && (
          <div role="alert" className="mb-3 text-sm">
            <p>{history.error.message}</p>
            <Button variant="outline" onClick={() => void history.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {history.isPending ? (
          <p role="status">Loading history…</p>
        ) : !runs.length && !history.isError ? (
          <p className="py-8 text-center text-muted-foreground">No runs yet</p>
        ) : runs.length > 0 ? (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Scheduled time</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden sm:table-cell">
                    Duration
                  </TableHead>
                  <TableHead>Chat</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.map((run) => {
                  const row = presentScheduleRun(run, {
                    timezone: schedule.timezone,
                  });
                  return (
                    <TableRow
                      key={row.id}
                      className="relative focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring"
                    >
                      <TableCell className="whitespace-normal">
                        <time
                          dateTime={row.exactScheduledFor ?? undefined}
                          title={row.exactScheduledFor ?? undefined}
                        >
                          {row.timeLabel}
                        </time>
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        {row.statusLabel}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        {row.durationLabel}
                      </TableCell>
                      <TableCell>
                        {row.conversationKey ? (
                          <Link
                            className="inline-flex min-h-6 items-center whitespace-normal underline after:absolute after:inset-0"
                            prefetch={false}
                            href={`/chat?thread=${encodeURIComponent(row.conversationKey)}`}
                          >
                            Open chat
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">None</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : null}
        {history.hasNextPage && (
          <Button
            className="mt-4"
            variant="outline"
            disabled={history.isFetching}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        )}
      </section>
    </main>
  );
}
