// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Bind the server-derived schedule identity after grant validation and slot claim. */
import "server-only";
import { resolveMakerReviewDeps } from "@/bootstrap/maker-review.factory";
import { beginMakerReview as review } from "@/features/capability-plane/maker-review";

export function beginMakerReview(identity: Parameters<typeof review>[1]) {
	return review(resolveMakerReviewDeps(identity), identity);
}
