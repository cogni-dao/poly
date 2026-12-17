// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Public allowlisted signing key only; an unconfigured home answers 404. */
import { NextResponse } from "next/server";
import { getContainer } from "@/bootstrap/container";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(): Promise<NextResponse> {
	const signer = await getContainer().prioritizerGuidance.getSigner();
	if (!signer)
		return NextResponse.json(
			{ error: "not_found" },
			{
				status: 404,
				headers: { "cache-control": "no-store" },
			},
		);
	return NextResponse.json(signer.jwks(), {
		headers: { "cache-control": "public, max-age=60" },
	});
}
