// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/paper-accounts/server/paper-metric-publication`
 * Purpose: Owner publication of a paper-only account to the node metric engine
 *   (task.1791071148, design atom `paper-metric-publication`): publish, unpublish, and the
 *   reader's publication lookup.
 * Scope: SQL on an app-role tenant transaction the caller opened. No HTTP, no container.
 * Invariants:
 *   - PUBLICATION_IS_CONSENT: a row is the owner's consent that `node-ai` may read this
 *     account's PAPER aggregates, and nothing else. It is not a grant: it never satisfies
 *     `account:read` or a write.
 *   - OWNED_NEVER_REACHABLE: publish and unpublish resolve the caller's OWNED account with a
 *     plain SELECT. They never use a reachable (granted) account and never create one.
 *   - DB_GUARDS_DECIDE: paper-only, the frozen identity and the connection freeze are
 *     Postgres triggers (migration 0128); this module maps their refusals.
 *   - UNPUBLISH_IS_FINAL: an account publishes once; a new arm needs a new account.
 *   - ACCOUNT_ID_STAYS_INSIDE: the lookup returns account ids to the in-process reader only;
 *     they never reach metric evidence.
 * Side-effects: IO (DB reads and writes through the caller's transaction).
 * Links: https://poly.cognidao.org/knowledge/paper-metric-publication
 * @public
 */

import { sql } from "drizzle-orm";

import type { PaperAccountTx } from "./provision-paper-account";

/** The internal principal every publication names as its reader. */
export const PAPER_METRIC_READER_USER_ID =
	"00000000-0000-4000-a000-0000000a0001";

export const PAPER_PUBLICATION_ALIAS = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Environments a publication may exist in; production refuses. */
export const PAPER_PUBLICATION_ENVIRONMENTS = [
	"local",
	"candidate-a",
	"preview",
] as const;
export type PaperPublicationEnvironment =
	(typeof PAPER_PUBLICATION_ENVIRONMENTS)[number];

export function isPaperPublicationEnvironment(
	environment: string | undefined,
): environment is PaperPublicationEnvironment {
	return (PAPER_PUBLICATION_ENVIRONMENTS as readonly string[]).includes(
		environment ?? "",
	);
}

export type PaperPublication = {
	publicationId: string;
	alias: string;
	environment: string;
	publishedAt: string;
	unpublishedAt: string | null;
};

export type PublishResult =
	| { kind: "created"; publication: PaperPublication }
	| { kind: "unchanged"; publication: PaperPublication }
	| { kind: "no_account" }
	| { kind: "already_published"; publication: PaperPublication }
	| { kind: "publication_closed"; publication: PaperPublication };

export type UnpublishResult =
	| { kind: "unpublished"; publication: PaperPublication }
	| { kind: "no_account" }
	| { kind: "not_published" };

type PublicationRow = {
	publication_id: string;
	alias: string;
	environment: string;
	published_at: string | Date;
	unpublished_at: string | Date | null;
};

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

const iso = (value: string | Date): string =>
	(value instanceof Date ? value : new Date(value)).toISOString();

const toPublication = (row: PublicationRow): PaperPublication => ({
	publicationId: row.publication_id,
	alias: row.alias,
	environment: row.environment,
	publishedAt: iso(row.published_at),
	unpublishedAt: row.unpublished_at === null ? null : iso(row.unpublished_at),
});

/** The account the caller OWNS. Plain SELECT: never creates one, never a granted account. */
async function ownedAccountId(
	tx: PaperAccountTx,
	ownerUserId: string,
): Promise<string | null> {
	const [row] = rowsOf<{ id: string }>(
		await tx.execute(sql`
			SELECT id FROM billing_accounts WHERE owner_user_id = ${ownerUserId} LIMIT 1
		`),
	);
	return row?.id ?? null;
}

async function ownPublication(
	tx: PaperAccountTx,
	accountId: string,
	ownerUserId: string,
): Promise<PaperPublication | null> {
	const [row] = rowsOf<PublicationRow>(
		await tx.execute(sql`
			SELECT publication_id, alias, environment, published_at, unpublished_at
			FROM poly_paper_metric_publications
			WHERE billing_account_id = ${accountId} AND owner_user_id = ${ownerUserId}
		`),
	);
	return row ? toPublication(row) : null;
}

/**
 * Publish the caller's owned account under `alias`. The caller validated the alias and the
 * environment. DB refusals throw; map them with {@link classifyPublishError}.
 */
export async function publishPaperAccount(
	tx: PaperAccountTx,
	input: {
		ownerUserId: string;
		alias: string;
		environment: PaperPublicationEnvironment;
	},
): Promise<PublishResult> {
	const accountId = await ownedAccountId(tx, input.ownerUserId);
	if (!accountId) return { kind: "no_account" };
	const existing = await ownPublication(tx, accountId, input.ownerUserId);
	if (existing) {
		if (existing.unpublishedAt !== null)
			return { kind: "publication_closed", publication: existing };
		return existing.alias === input.alias &&
			existing.environment === input.environment
			? { kind: "unchanged", publication: existing }
			: { kind: "already_published", publication: existing };
	}
	const [row] = rowsOf<PublicationRow>(
		await tx.execute(sql`
			INSERT INTO poly_paper_metric_publications
				(billing_account_id, owner_user_id, reader_user_id, environment, alias)
			VALUES (${accountId}, ${input.ownerUserId}, ${PAPER_METRIC_READER_USER_ID},
				${input.environment}, ${input.alias})
			RETURNING publication_id, alias, environment, published_at, unpublished_at
		`),
	);
	if (!row) throw new Error("paper_publication_insert_returned_nothing");
	return { kind: "created", publication: toPublication(row) };
}

/** Unpublish the caller's live publication. Final: the account can never publish again. */
export async function unpublishPaperAccount(
	tx: PaperAccountTx,
	input: { ownerUserId: string },
): Promise<UnpublishResult> {
	const accountId = await ownedAccountId(tx, input.ownerUserId);
	if (!accountId) return { kind: "no_account" };
	const [row] = rowsOf<PublicationRow>(
		await tx.execute(sql`
			UPDATE poly_paper_metric_publications SET unpublished_at = now()
			WHERE billing_account_id = ${accountId} AND owner_user_id = ${input.ownerUserId}
				AND unpublished_at IS NULL
			RETURNING publication_id, alias, environment, published_at, unpublished_at
		`),
	);
	return row
		? { kind: "unpublished", publication: toPublication(row) }
		: { kind: "not_published" };
}

export type PublishRefusal =
	| "publication_not_paper_only"
	| "alias_taken"
	| "already_published";

/** Map a refused publish insert; null for an error this module does not own. */
export function classifyPublishError(error: unknown): PublishRefusal | null {
	for (let e = error, depth = 0; e && depth < 4; depth += 1) {
		const err = e as {
			message?: unknown;
			code?: unknown;
			constraint_name?: unknown;
			constraint?: unknown;
			cause?: unknown;
		};
		if (
			typeof err.message === "string" &&
			err.message.includes("publication_not_paper_only")
		)
			return "publication_not_paper_only";
		if (err.code === "23505") {
			const constraint = String(err.constraint_name ?? err.constraint ?? "");
			return constraint === "poly_paper_metric_publications_alias_unique"
				? "alias_taken"
				: "already_published";
		}
		e = err.cause;
	}
	return null;
}

/**
 * The reader's lookup (`node-ai`): which of these publication ids are live and visible, with
 * their account and alias. RLS shows the reader only live publications that name it. Run it
 * inside a READ ONLY app-role tenant transaction of the reader.
 */
export async function resolvePaperPublications(
	tx: PaperAccountTx,
	publicationIds: readonly string[],
): Promise<Map<string, { billingAccountId: string; alias: string }>> {
	const ids = [...new Set(publicationIds)];
	if (ids.length === 0) return new Map();
	const rows = rowsOf<{
		publication_id: string;
		billing_account_id: string;
		alias: string;
	}>(
		await tx.execute(sql`
			SELECT publication_id, billing_account_id, alias
			FROM poly_paper_metric_publications
			WHERE publication_id IN (${sql.join(
				ids.map((id) => sql`${id}::uuid`),
				sql`, `,
			)})
		`),
	);
	return new Map(
		rows.map((r) => [
			r.publication_id,
			{ billingAccountId: r.billing_account_id, alias: r.alias },
		]),
	);
}
