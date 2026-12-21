// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/paper-accounts/server/provision-paper-account`
 * Purpose: Create a paper trading account as a first-class tenant — one
 *   `poly_wallet_connections` row with `kind = 'paper'` plus the default
 *   `poly_wallet_grants` row, written atomically. This is the paper analogue of
 *   `PrivyPolyTraderWalletAdapter.provisionWithGrant`.
 * Scope: Domain write only. The caller supplies the transaction-capable db
 *   handle and the already-resolved tenant (features must not reach into
 *   `adapters/server` or `bootstrap`). Does NOT call Privy, does NOT create
 *   key material, does NOT touch the chain, and does NOT read a balance.
 * Invariants:
 *   - GRANT_OR_NOTHING: the connection row and the grant row land in one
 *     transaction. `authorizeIntent` is fail-closed on a missing grant, so a
 *     connection without one is a soft-bricked account. This mirrors the
 *     reason `provisionWithGrant` exists for the live path.
 *   - APPROVALS_PRESTAMPED: `trading_approvals_ready_at` is set at creation.
 *     Paper needs no on-chain approvals, and `authorizeIntent` fail-closes on
 *     NULL, so leaving it null would make the account permanently unable to
 *     place even a simulated order.
 *   - SERIALIZED_PER_TENANT: takes the same `pg_advisory_xact_lock(hashtext(
 *     billing_account_id))` the live provision path takes, so paper creation
 *     and live provisioning cannot interleave for one tenant. The partial
 *     unique index on (billing_account_id, kind) is the DB-level backstop.
 *   - IDEMPOTENT: an existing active paper row is returned as-is with
 *     `created: false`. Re-posting never mints a second account and never
 *     silently re-seeds the balance of an account that may already have traded.
 *   - NO_FABRICATED_VALUES: `seedUsdc` is supplied by the caller and persisted
 *     verbatim as a fixed-point string. Nothing here defaults, rounds toward,
 *     or infers a starting balance.
 * Side-effects: IO (DB writes inside a caller-visible transaction).
 * Links: https://poly.cognidao.org/knowledge/capability-plane-contract, migration 0082
 * @public
 */

import type { Database } from "@cogni/db-client";
import { polyWalletConnections } from "@cogni/db-schema/wallet-connections";
import { polyWalletGrants } from "@cogni/db-schema/wallet-grants";
import { PAPER_RUNAWAY_FUSE_USDC_24H } from "./paper-runaway-fuse";
import { and, eq, isNull, sql } from "drizzle-orm";

import { derivePaperAccountAddress } from "../paper-account-address";
import {
	enrolledPaperGrantAuthority,
	enrolledPaperGrantMatches,
} from "./experiment-grant";

/**
 * A Drizzle transaction handle, derived from the app's concrete `Database` so
 * it is exactly the type `withTenantScope(getAppDb(), ...)` hands its
 * callback. Deriving it from `PostgresJsDatabase<Record<string, unknown>>`
 * instead would NOT match: `Database` carries the full schema as its generic
 * argument, so the two transaction types differ.
 *
 * Taking the transaction rather than the database is deliberate:
 * `withTenantScope` already opens one — that is where
 * `SET LOCAL app.current_user_id` lives, and SET LOCAL is scoped to the
 * transaction — so opening a second one here would nest a pointless savepoint
 * and would let a caller write without ever entering the RLS scope.
 */
export type PaperAccountTx = Parameters<
	Parameters<Database["transaction"]>[0]
>[0];

/** The `kind` discriminator value for paper rows (migration 0082). */
export const PAPER_CONNECTION_KIND = "paper";

/**
 * Scopes auto-issued with a paper account. Identical to the live default so a
 * paper account is cap-for-cap and scope-for-scope comparable to the live one
 * it is twinning; see GRANT_CAPS_MIRROR_LIVE in the contract.
 */
const PAPER_GRANT_SCOPES = ["poly:trade:buy", "poly:trade:sell"] as const;

/**
 * Fills-per-hour ceiling baked into the paper grant. Same value the live
 * default grant uses, for the same twin-comparability reason.
 */
const PAPER_GRANT_HOURLY_FILLS_CAP = 10_000;

/** Decimal places on `poly_wallet_connections.paper_seed_usdc`. */
const PAPER_SEED_SCALE = 8;

export type ProvisionPaperAccountInput = {
	billingAccountId: string;
	createdByUserId: string;
	/** Who accepted the disclosure — constrained to 'user' | 'agent' by CHECK. */
	actorKind: "user" | "agent";
	actorId: string;
	seedUsdc: number;
	/**
	 * Required for an experiment. For an ordinary account it is stored when sent
	 * (copy-trade sizing still reads it) and the venue does not enforce it; when
	 * absent the runaway fuse is stored (ONE_CAP_LAYER, bug.5197).
	 */
	defaultGrant?:
		| { perOrderUsdcCap: number; dailyUsdcCap: number }
		| undefined;
	experiment?: {
		experimentId: string;
		arm: string;
		stopPolicy: "first_order" | "continuous";
		stopAt: string;
		environment: "local" | "preview";
		credentialExpiresAtMs: number;
	};
	/** Injected for determinism in tests. */
	now?: Date;
};

export type ProvisionPaperAccountResult = {
	connectionId: string;
	address: `0x${string}`;
	seedUsdc: string;
	created: boolean;
	experiment?: {
		experimentId: string;
		arm: string;
		stopPolicy: "first_order" | "continuous";
		stopAt: string;
		retiredAt: string | null;
	} | null;
};

/**
 * Create (or idempotently return) the tenant's paper trading account.
 *
 * Must be called inside a transaction — see GRANT_OR_NOTHING.
 *
 * @param tx - An OPEN transaction. Callers get one from `withTenantScope`,
 *   which also sets the RLS actor; writing through the app role means the
 *   `tenant_isolation` WITH CHECK clause is a second, independent guarantee
 *   that this row lands on the caller's own billing account.
 * @public
 */
export async function provisionPaperAccount(
	tx: PaperAccountTx,
	input: ProvisionPaperAccountInput,
): Promise<ProvisionPaperAccountResult> {
	const now = input.now ?? new Date();
	const address = derivePaperAccountAddress(input.billingAccountId);
	const seedUsdc = input.seedUsdc.toFixed(PAPER_SEED_SCALE);

	// Same lock key the live provision path uses, so a concurrent /connect and
	// /paper-account for one tenant serialize instead of racing the generation
	// counter or the unique index.
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext(${input.billingAccountId}))`,
	);

	if (
		input.experiment &&
		(!input.defaultGrant ||
			input.actorKind !== "agent" ||
			!Number.isSafeInteger(input.experiment.credentialExpiresAtMs) ||
			new Date(input.experiment.stopAt).getTime() >
				input.experiment.credentialExpiresAtMs ||
			input.actorId !== input.createdByUserId ||
			input.seedUsdc !== 10000 ||
			(input.defaultGrant?.perOrderUsdcCap ?? 0) > 8 ||
			(input.defaultGrant?.dailyUsdcCap ?? 0) > 10000 ||
			new Date(input.experiment.stopAt).getTime() <= now.getTime() ||
			new Date(input.experiment.stopAt).getTime() > now.getTime() + 86400000)
	)
		throw new Error("invalid_paper_experiment");

	const existing = await tx
		.select({
			id: polyWalletConnections.id,
			address: polyWalletConnections.address,
			paperSeedUsdc: polyWalletConnections.paperSeedUsdc,
		})
		.from(polyWalletConnections)
		.where(
			and(
				eq(polyWalletConnections.billingAccountId, input.billingAccountId),
				eq(polyWalletConnections.kind, PAPER_CONNECTION_KIND),
				isNull(polyWalletConnections.revokedAt),
			),
		)
		.limit(1);

	if (existing[0]) {
		const row = existing[0];
		if (input.experiment) {
			const rows = await tx.execute(
				sql`select experiment_id, arm, stop_policy, stop_at, retired_at from poly_paper_experiments where billing_account_id=${input.billingAccountId} and owner_user_id=${input.createdByUserId} and connection_id=${row.id} and environment=${input.experiment.environment}`,
			);
			const enrolled = (
				rows as unknown as Array<{
					experiment_id: string;
					arm: string;
					stop_policy: "first_order" | "continuous";
					stop_at: Date;
					retired_at: Date | null;
				}>
			)[0];
			const grants = await tx.execute(
				sql`select g.per_order_usdc_cap, g.daily_usdc_cap, g.expires_at from poly_wallet_grants g join poly_paper_experiments e on e.billing_account_id=g.billing_account_id and e.connection_id=g.wallet_connection_id where e.billing_account_id=${input.billingAccountId} and e.connection_id=${row.id} and ${enrolledPaperGrantMatches} and g.created_by_user_id=e.owner_user_id and g.revoked_at is null and g.expires_at=e.stop_at and g.expires_at > ${now.toISOString()}::timestamptz limit 1`,
			);
			const grant = (
				grants as unknown as Array<{
					per_order_usdc_cap: string;
					daily_usdc_cap: string;
					expires_at: Date | string | null;
				}>
			)[0];
			if (
				Number(row.paperSeedUsdc) !== input.seedUsdc ||
				!grant ||
				Number(grant.per_order_usdc_cap) !==
					input.defaultGrant?.perOrderUsdcCap ||
				Number(grant.daily_usdc_cap) !== input.defaultGrant?.dailyUsdcCap ||
				!grant.expires_at ||
				new Date(grant.expires_at).getTime() !==
					new Date(input.experiment.stopAt).getTime() ||
				!enrolled ||
				enrolled.retired_at ||
				enrolled.experiment_id !== input.experiment.experimentId ||
				enrolled.arm !== input.experiment.arm ||
				enrolled.stop_policy !== input.experiment.stopPolicy ||
				new Date(enrolled.stop_at).getTime() !==
					new Date(input.experiment.stopAt).getTime()
			)
				throw new Error("paper_experiment_conflict");
		}
		// A normal authenticated owner POST may reaffirm consent provenance after a
		// legacy writer stamped every principal as user. Never reseed or alter grants.
		if (input.actorId === input.createdByUserId) {
			await tx
				.update(polyWalletConnections)
				.set({
					custodialConsentAcceptedAt: now,
					custodialConsentActorKind: input.actorKind,
					custodialConsentActorId: input.actorId,
				})
				.where(
					and(
						eq(polyWalletConnections.id, row.id),
						eq(polyWalletConnections.billingAccountId, input.billingAccountId),
						eq(polyWalletConnections.createdByUserId, input.createdByUserId),
						eq(polyWalletConnections.kind, PAPER_CONNECTION_KIND),
						isNull(polyWalletConnections.revokedAt),
					),
				);
		}
		// IDEMPOTENT: do not re-seed. The account may already have traded, and
		// rewriting its starting balance would silently invalidate every NAV
		// point derived from it.
		return {
			connectionId: row.id,
			address: row.address as `0x${string}`,
			// PAPER_SEED_DECLARED guarantees non-null for a paper row; the `??` is
			// a type narrowing, not a default.
			seedUsdc: row.paperSeedUsdc ?? seedUsdc,
			created: false,
		};
	}

	const [inserted] = await tx
		.insert(polyWalletConnections)
		.values({
			billingAccountId: input.billingAccountId,
			createdByUserId: input.createdByUserId,
			kind: PAPER_CONNECTION_KIND,
			// Privy / AEAD columns stay NULL — a paper account holds no custody.
			// The `live_requires_custody` CHECK permits this only for kind='paper'.
			privyWalletId: null,
			clobApiKeyCiphertext: null,
			encryptionKeyId: null,
			address,
			// Both identity columns are the synthetic address: `funder_address` is
			// what every downstream reader treats as the trading account
			// (readWalletBalanceFact keys off funder_address alone, and a NULL
			// there reads as `no_wallet`).
			funderAddress: address,
			paperSeedUsdc: seedUsdc,
			custodialConsentAcceptedAt: now,
			custodialConsentActorKind: input.actorKind,
			custodialConsentActorId: input.actorId,
			// APPROVALS_PRESTAMPED — see the module invariants.
			tradingApprovalsReadyAt: now,
		})
		.returning({ id: polyWalletConnections.id });

	if (!inserted) {
		throw new Error("paper account insert returned no row");
	}

	// GRANT_OR_NOTHING: same transaction, so a crash cannot leave a paper
	// account that can never authorize an intent.
	const [grant] = await tx
		.insert(polyWalletGrants)
		.values({
			billingAccountId: input.billingAccountId,
			walletConnectionId: inserted.id,
			createdByUserId: input.createdByUserId,
			scopes: [...PAPER_GRANT_SCOPES],
			perOrderUsdcCap: (
				input.defaultGrant?.perOrderUsdcCap ?? PAPER_RUNAWAY_FUSE_USDC_24H
			).toFixed(2),
			dailyUsdcCap: (
				input.defaultGrant?.dailyUsdcCap ?? PAPER_RUNAWAY_FUSE_USDC_24H
			).toFixed(2),
			hourlyFillsCap: PAPER_GRANT_HOURLY_FILLS_CAP,
			expiresAt: input.experiment ? new Date(input.experiment.stopAt) : null,
		})
		.returning({ id: polyWalletGrants.id });
	if (!grant) throw new Error("paper grant insert returned no row");

	if (input.experiment) {
		await tx.execute(
			sql`insert into poly_paper_experiments (billing_account_id, owner_user_id, connection_id, grant_id, grant_authority, environment, experiment_id, arm, stop_policy, stop_at) select ${input.billingAccountId}, ${input.createdByUserId}, ${inserted.id}, g.id, ${enrolledPaperGrantAuthority}, ${input.experiment.environment}, ${input.experiment.experimentId}, ${input.experiment.arm}, ${input.experiment.stopPolicy}, ${new Date(input.experiment.stopAt).toISOString()}::timestamptz from poly_wallet_grants g where g.id=${grant.id}`,
		);
	}
	return {
		connectionId: inserted.id,
		address,
		seedUsdc,
		created: true,
	};
}

/** Read only the authenticated owner's frozen enrollment. */
export async function readPaperExperiment(
	tx: PaperAccountTx,
	ownerUserId: string,
) {
	const rows = await tx.execute(
		sql`select experiment_id, arm, stop_policy, stop_at, retired_at from poly_paper_experiments where owner_user_id=${ownerUserId} limit 1`,
	);
	const row = (
		rows as unknown as Array<{
			experiment_id: string;
			arm: string;
			stop_policy: "first_order" | "continuous";
			stop_at: Date;
			retired_at: Date | null;
		}>
	)[0];
	return row
		? {
				experimentId: row.experiment_id,
				arm: row.arm,
				stopPolicy: row.stop_policy,
				stopAt: new Date(row.stop_at).toISOString(),
				retiredAt: row.retired_at
					? new Date(row.retired_at).toISOString()
					: null,
			}
		: null;
}
