// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Compress the adapter's message to the operative clause. */
export function summarizeLedgerError(error: string | null): string | null {
	if (!error) return null;
	const clob = /clob_error="([^"]+)"/.exec(error);
	if (clob?.[1]) return clob[1];
	const reason = /reason="([^"]+)"/.exec(error);
	if (reason?.[1]) return reason[1];
	return error.length > 160 ? `${error.slice(0, 160)}…` : error;
}
