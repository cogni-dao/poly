import type { OrderIntent } from "../domain/order.js";

/**
 * MAKER_ONLY_PLACEMENT (#427): the one post-only rule. `post_only: true` always rests
 * post-only. A `limit` placement rests post-only unless the intent opts in to taking.
 * Any other placement can take liquidity. `placeOrder` and the signed-order guard both
 * read this rule, and the receipt returns its value as `post_only`, which the order
 * ledger stores as the row's maker evidence (task.1791071044).
 */
export function isPostOnlyIntent(intent: OrderIntent): boolean {
	const attributes = intent.attributes;
	if (attributes?.post_only === true) return true;
	return attributes?.placement === "limit" && !isTakerOptIn(intent);
}

/** The one reviewed taker opt-in read. Paper and live adapters use this, never the raw key. */
export function isTakerOptIn(intent: OrderIntent): boolean {
	return intent.attributes?.allow_taker === true;
}
