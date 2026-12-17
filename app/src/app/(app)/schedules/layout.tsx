// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Preserve the owner’s schedule draft when opening run history. */
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { getServerSessionUser } from "@/lib/auth/server";
import { SchedulesWorkspace } from "./view";

export default async function SchedulesLayout({
  children,
}: {
  children: ReactNode;
}) {
  const user = await getServerSessionUser();
  if (!user) redirect("/");
  return <SchedulesWorkspace key={user.id}>{children}</SchedulesWorkspace>;
}
