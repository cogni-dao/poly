// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Resolve only the public key set for the public JWKS route. */
import { getContainer } from "@/bootstrap/container";

export async function getPublicJwks() {
	return getContainer().prioritizerGuidance.getPublicJwks();
}
