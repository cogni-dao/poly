// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/schedules/view`
 * Purpose: Helps a human decide which agent run to schedule, inspect or pause.
 * Scope: Manages schedule list, create form, toggle, and delete. Does not implement business logic.
 * Invariants: Uses React Query for data fetching and mutations
 * Side-effects: IO
 * Links: [fetchSchedules](./_api/fetchSchedules.ts), [createSchedule](./_api/createSchedule.ts)
 * @public
 */

"use client";

import type { ModelRef } from "@cogni/ai-core";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ChevronUp, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useSelectedLayoutSegment } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import {
  Badge,
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components";
import { ModelPicker } from "@/features/ai/components/ModelPicker";
import { useModels } from "@/features/ai/hooks/useModels";
import { createSchedule } from "./_api/createSchedule";
import { deleteSchedule } from "./_api/deleteSchedule";
import { fetchAgents } from "./_api/fetchAgents";
import { fetchSchedules } from "./_api/fetchSchedules";
import { updateSchedule } from "./_api/updateSchedule";

const PAGE_SIZE = 20;
const SCHEDULE_PRESETS = [
  { label: "Every minute", value: "* * * * *" },
  { label: "Every 2 minutes", value: "*/2 * * * *" },
  { label: "Every 5 minutes", value: "*/5 * * * *" },
  { label: "Every 10 minutes", value: "*/10 * * * *" },
  { label: "Every 15 minutes", value: "*/15 * * * *" },
  { label: "Every 30 minutes", value: "*/30 * * * *" },
  { label: "Hourly", value: "0 * * * *" },
  { label: "Hourly at :10", value: "10 * * * *" },
  { label: "Daily at 9:00 AM", value: "0 9 * * *" },
  { label: "Daily at 6:00 PM", value: "0 18 * * *" },
  { label: "Weekly (Monday 9 AM)", value: "0 9 * * 1" },
];

const TIMEZONE_PRESETS = [
  { label: "UTC", value: "UTC" },
  { label: "Eastern (US)", value: "America/New_York" },
  { label: "Pacific (US)", value: "America/Los_Angeles" },
  { label: "Central European", value: "Europe/Paris" },
  { label: "Manila", value: "Asia/Manila" },
];

function cronToHumanReadable(cron: string): string {
  const preset = SCHEDULE_PRESETS.find((p) => p.value === cron);
  if (preset) return preset.label;
  return cron;
}

type ScheduleFilter = "all" | "active" | "paused";
function readLocation(): { filter: ScheduleFilter; offset: number } {
  const params = new URLSearchParams(
    typeof window === "undefined" ? "" : window.location.search
  );
  const filter = params.get("filter");
  const page = Number(params.get("page"));
  return {
    filter: filter === "active" || filter === "paused" ? filter : "all",
    offset:
      Number.isSafeInteger(page) &&
      page >= 1 &&
      (page - 1) * PAGE_SIZE <= 2147483647
        ? (page - 1) * PAGE_SIZE
        : 0,
  };
}

/** Direct history links need no list reads. Retain the list after its first visit. */
export function SchedulesWorkspace({ children }: { children: ReactNode }) {
  const showingList = useSelectedLayoutSegment() === null;
  const [visited, setVisited] = useState(showingList);
  useEffect(() => {
    if (showingList) setVisited(true);
  }, [showingList]);
  return (
    <>
      {(showingList || visited) && (
        <div hidden={!showingList}>
          <SchedulesView visible={showingList} />
        </div>
      )}
      {children}
    </>
  );
}

function SchedulesView({ visible }: { visible: boolean }) {
  const queryClient = useQueryClient();
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [{ filter, offset }, setLocation] = useState(readLocation);
  useEffect(() => {
    if (!visible) return;
    const restore = () => setLocation(readLocation());
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [visible]);
  const navigate = useCallback(
    (next: ScheduleFilter, start: number, replace = false) => {
      const url = new URL(window.location.href);
      if (next === "all") url.searchParams.delete("filter");
      else url.searchParams.set("filter", next);
      if (start === 0) url.searchParams.delete("page");
      else url.searchParams.set("page", String(start / PAGE_SIZE + 1));
      if (replace) window.history.replaceState(null, "", url);
      else if (url.href !== window.location.href)
        window.history.pushState(null, "", url);
      setLocation(readLocation());
    },
    []
  );
  const [prompt, setPrompt] = useState("");
  const [selectedAgent, setSelectedAgent] = useState("");
  const [selectedCron, setSelectedCron] = useState("");
  const [selectedTimezone, setSelectedTimezone] = useState("UTC");
  const [selectedModelRef, setSelectedModelRef] = useState<ModelRef | null>(
    null
  );
  const [mutationError, setMutationError] = useState<string | null>(null);

  const {
    data: schedulesData,
    isLoading: schedulesLoading,
    error: schedulesError,
    isPlaceholderData: changingPage,
  } = useQuery({
    queryKey: ["schedules", "overview", filter, offset],
    enabled: visible,
    queryFn: () => fetchSchedules({ filter, offset, limit: PAGE_SIZE }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    retry: 2,
  });

  const {
    data: agentsData,
    isLoading: agentsLoading,
    error: agentsError,
  } = useQuery({
    queryKey: ["agents"],
    queryFn: fetchAgents,
    staleTime: 60_000,
    gcTime: 10 * 60_000,
    retry: 2,
  });

  const {
    data: modelsData,
    isLoading: modelsLoading,
    error: modelsError,
  } = useModels();

  // Set default model when models data loads
  useEffect(() => {
    if (modelsData?.defaultRef && !selectedModelRef) {
      setSelectedModelRef(modelsData.defaultRef);
    }
  }, [modelsData?.defaultRef, selectedModelRef]);

  const createMutation = useMutation({
    mutationFn: createSchedule,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
      if (visible) navigate("all", 0);
      setPrompt("");
      setSelectedAgent("");
      setSelectedCron("");
      setSelectedTimezone("UTC");
      setSelectedModelRef(modelsData?.defaultRef ?? null);
      setIsFormOpen(false);
      setMutationError(null);
    },
    onError: (error: Error) => {
      setMutationError(error.message);
    },
  });

  const updateMutation = useMutation({
    mutationFn: updateSchedule,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
      setMutationError(null);
    },
    onError: (error: Error) => {
      setMutationError(error.message);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: deleteSchedule,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
      setMutationError(null);
    },
    onError: (error: Error) => {
      setMutationError(error.message);
    },
  });

  const makerDuty =
    selectedAgent === "langgraph:poly-algorithm-evaluation" &&
    selectedCron === "10 * * * *";

  const handleCreate = () => {
    if (!prompt.trim() || !selectedAgent || !selectedCron || !selectedModelRef)
      return;
    if (makerDuty && selectedModelRef.providerKey !== "platform") return;
    createMutation.mutate({
      graphId: selectedAgent,
      input: {
        messages: [{ role: "user", content: prompt.trim() }],
        modelRef: selectedModelRef,
        ...(makerDuty
          ? { _meta: { purpose: "poly-maker-review-v2", version: 2 } }
          : {}),
      },
      cron: selectedCron,
      timezone: selectedTimezone,
    });
  };

  const handleToggle = (id: string, currentEnabled: boolean) => {
    updateMutation.mutate({ id, data: { enabled: !currentEnabled } });
  };

  const handleDelete = (id: string) => {
    deleteMutation.mutate(id);
  };

  const agents = agentsData?.agents ?? [];
  const visibleSchedules = schedulesData?.schedules ?? [];
  const counts = schedulesData?.counts ?? { all: 0, active: 0, paused: 0 };
  const total = counts[filter];
  // The last row on this page may have been paused or deleted.
  useEffect(() => {
    if (
      visible &&
      schedulesData &&
      !changingPage &&
      offset > 0 &&
      offset >= total
    ) {
      navigate(
        filter,
        Math.max(0, Math.ceil(total / PAGE_SIZE) - 1) * PAGE_SIZE,
        true
      );
    }
  }, [visible, schedulesData, changingPage, offset, total, filter, navigate]);
  const models = modelsData?.models ?? [];
  const platformModels = models.filter(
    (model) => model.ref.providerKey === "platform"
  );
  const defaultModelId = modelsData?.defaultRef?.modelId ?? "";
  const hasAgents = agents.length > 0;
  const hasModels = models.length > 0;
  const isFormValid =
    prompt.trim() &&
    selectedAgent &&
    selectedCron &&
    selectedModelRef &&
    (!makerDuty || selectedModelRef.providerKey === "platform") &&
    hasAgents &&
    hasModels;

  if (schedulesError) {
    const error = schedulesError;
    return (
      <div className="mx-auto flex max-w-[var(--max-width-container-screen)] flex-col gap-8 p-4 md:p-8 lg:px-16">
        <div className="rounded-lg border border-destructive bg-destructive/10 p-6">
          <h2 className="font-semibold text-destructive text-lg">
            Error loading data
          </h2>
          <p className="text-muted-foreground text-sm">
            {error instanceof Error ? error.message : "Unknown error"}
          </p>
        </div>
      </div>
    );
  }

  if (schedulesLoading) {
    return (
      <div className="mx-auto flex max-w-[var(--max-width-container-screen)] flex-col gap-8 p-4 md:p-8 lg:px-16">
        <div className="animate-pulse space-y-8">
          <div className="h-8 w-48 rounded-md bg-muted" />
          <div className="h-64 rounded-lg bg-muted" />
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-[var(--max-width-container-screen)] flex-col gap-8 p-4 md:p-8 lg:px-16">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h1 className="font-bold text-3xl tracking-tight">Schedules</h1>
        <Button
          variant="default"
          size="sm"
          onClick={() => setIsFormOpen(!isFormOpen)}
        >
          {isFormOpen ? (
            <ChevronUp className="mr-2 h-4 w-4" />
          ) : (
            <Plus className="mr-2 h-4 w-4" />
          )}
          {isFormOpen ? "Close" : "Create Schedule"}
        </Button>
      </div>

      {/* Mutation Error */}
      {mutationError && (
        <div className="rounded-lg border border-destructive bg-destructive/10 p-4">
          <p className="text-destructive text-sm">{mutationError}</p>
        </div>
      )}

      {/* Create Form */}
      {isFormOpen && (
        <div className="rounded-lg border bg-card p-6">
          <h2 className="mb-4 font-semibold text-lg">New Schedule</h2>
          {(agentsLoading || modelsLoading) && (
            <p role="status" className="mb-4 text-sm">
              Loading creation options…
            </p>
          )}
          {(agentsError || modelsError) && (
            <div role="alert" className="mb-4 text-sm">
              Creation options are unavailable. Existing schedules remain
              accessible.{" "}
              <Button
                variant="ghost"
                onClick={() => {
                  void queryClient.invalidateQueries({ queryKey: ["agents"] });
                  void queryClient.invalidateQueries({
                    queryKey: ["ai-models"],
                  });
                }}
              >
                Try again
              </Button>
            </div>
          )}
          <div className="grid gap-4 md:grid-cols-2">
            {/* Prompt */}
            <div className="md:col-span-2">
              <label
                htmlFor="prompt"
                className="mb-2 block font-medium text-sm"
              >
                Prompt
              </label>
              <Input
                id="prompt"
                placeholder="Enter the prompt for this scheduled run..."
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
              {makerDuty && (
                  <p className="text-muted-foreground text-sm">
                    This maker review uses its own evidence and ignores the
                    prompt.
                  </p>
                )}
            </div>

            {/* Agent Select */}
            <div>
              <label htmlFor="agent" className="mb-2 block font-medium text-sm">
                Agent
              </label>
              {!hasAgents ? (
                <p className="text-muted-foreground text-sm">
                  No agents available. Configure agents first.
                </p>
              ) : (
                <Select value={selectedAgent} onValueChange={setSelectedAgent}>
                  <SelectTrigger id="agent">
                    <SelectValue placeholder="Select an agent" />
                  </SelectTrigger>
                  <SelectContent>
                    {agents.map((agent) => (
                      <SelectItem key={agent.graphId} value={agent.graphId}>
                        {agent.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>

            {/* Model Select */}
            <div>
              <div className="mb-2 font-medium text-sm">Model</div>
              {makerDuty ? (
                <>
                  <Select
                    value={selectedModelRef?.providerKey === "platform" ? selectedModelRef.modelId : ""}
                    onValueChange={(id) => {
                      const model = platformModels.find(
                        (item) => item.ref.modelId === id
                      );
                      if (model) setSelectedModelRef(model.ref);
                    }}
                  >
                    <SelectTrigger aria-label="Model">
                      <SelectValue placeholder="Select a platform model" />
                    </SelectTrigger>
                    <SelectContent>
                      {platformModels.map((model) => (
                        <SelectItem key={model.ref.modelId} value={model.ref.modelId}>
                          {model.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-muted-foreground text-sm">
                    Maker review requires a platform model.
                  </p>
                </>
              ) : (
                <ModelPicker
                  models={models}
                  value={selectedModelRef?.modelId || defaultModelId}
                  onValueChange={setSelectedModelRef}
                  disabled={!hasModels}
                />
              )}
            </div>

            {/* Frequency Select */}
            <div>
              <label
                htmlFor="frequency"
                className="mb-2 block font-medium text-sm"
              >
                Frequency
              </label>
              <Select value={selectedCron} onValueChange={setSelectedCron}>
                <SelectTrigger id="frequency">
                  <SelectValue placeholder="Select frequency" />
                </SelectTrigger>
                <SelectContent>
                  {SCHEDULE_PRESETS.map((preset) => (
                    <SelectItem key={preset.value} value={preset.value}>
                      {preset.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Timezone Select */}
            <div>
              <label
                htmlFor="timezone"
                className="mb-2 block font-medium text-sm"
              >
                Timezone
              </label>
              <Select
                value={selectedTimezone}
                onValueChange={setSelectedTimezone}
              >
                <SelectTrigger id="timezone">
                  <SelectValue placeholder="Select timezone" />
                </SelectTrigger>
                <SelectContent>
                  {TIMEZONE_PRESETS.map((tz) => (
                    <SelectItem key={tz.value} value={tz.value}>
                      {tz.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Submit */}
            <div className="flex items-end md:col-span-2">
              <Button
                variant="default"
                onClick={handleCreate}
                disabled={!isFormValid || createMutation.isPending}
              >
                {createMutation.isPending ? "Creating..." : "Create Schedule"}
              </Button>
            </div>
          </div>
        </div>
      )}

      <fieldset
        aria-label="Filter schedules"
        className="flex flex-wrap gap-2 tabular-nums"
      >
        {(["all", "active", "paused"] as const).map((value) => (
          <Button
            key={value}
            variant={filter === value ? "default" : "outline"}
            size="sm"
            aria-pressed={filter === value}
            onClick={() => navigate(value, 0)}
          >
            {value === "all" ? "All" : value === "active" ? "Active" : "Paused"}{" "}
            ({counts[value]})
          </Button>
        ))}
      </fieldset>
      {/* Schedules Table */}
      <div aria-busy={changingPage}>
        {visibleSchedules.length === 0 ? (
          <div className="rounded-lg border bg-card p-12 text-center">
            <p className="text-muted-foreground">
              {filter === "all" ? "No schedules" : `No ${filter} schedules`}
            </p>
            <p className="mt-2 text-muted-foreground text-sm">
              Create your first schedule to automate graph runs.
            </p>
          </div>
        ) : (
          <div className="rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="hidden lg:table-cell">Status</TableHead>
                  <TableHead>Agent</TableHead>
                  <TableHead className="hidden lg:table-cell">
                    Schedule
                  </TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleSchedules.map((schedule) => {
                  return (
                    <TableRow
                      key={schedule.id}
                      className="relative focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring"
                    >
                      <TableCell className="hidden lg:table-cell">
                        <Badge
                          intent={schedule.enabled ? "default" : "secondary"}
                          size="sm"
                        >
                          {schedule.enabled ? "Enabled" : "Disabled"}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-40 whitespace-normal font-medium">
                        <Link
                          title="View runs"
                          className="inline-flex min-h-6 items-center wrap-anywhere underline after:absolute after:inset-0"
                          prefetch={false}
                          href={`/schedules/${schedule.id}`}
                        >
                          {agents.find(
                            (agent) => agent.graphId === schedule.graphId
                          )?.name ??
                            schedule.graphId.split(":").pop() ??
                            schedule.graphId}
                        </Link>
                        <div className="wrap-anywhere text-muted-foreground text-xs lg:hidden">
                          {schedule.enabled ? "Active" : "Paused"} ·{" "}
                          {cronToHumanReadable(schedule.cron)}
                        </div>
                      </TableCell>
                      <TableCell className="hidden whitespace-normal lg:table-cell">
                        {cronToHumanReadable(schedule.cron)} ·{" "}
                        {schedule.timezone}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="relative z-10 ml-auto flex w-fit items-center gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              handleToggle(schedule.id, schedule.enabled)
                            }
                            disabled={changingPage || updateMutation.isPending}
                          >
                            {schedule.enabled ? "Disable" : "Enable"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleDelete(schedule.id)}
                            aria-label={`Delete ${schedule.graphId} schedule`}
                            disabled={changingPage || deleteMutation.isPending}
                          >
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      {(total > PAGE_SIZE || offset > 0) && (
        <nav
          aria-label="Schedule pages"
          className="flex flex-wrap items-center justify-between gap-2"
        >
          <Button
            size="sm"
            variant="outline"
            disabled={changingPage || offset === 0}
            onClick={() => navigate(filter, Math.max(0, offset - PAGE_SIZE))}
          >
            Previous
          </Button>
          <span className="text-sm" aria-live="polite">
            {changingPage
              ? "Loading…"
              : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} of ${total}`}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={changingPage || offset + PAGE_SIZE >= total}
            onClick={() => navigate(filter, offset + PAGE_SIZE)}
          >
            Next
          </Button>
        </nav>
      )}
    </div>
  );
}
