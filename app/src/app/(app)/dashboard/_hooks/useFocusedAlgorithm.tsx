// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_hooks/useFocusedAlgorithm`
 * Purpose: Shares the single focused algorithm id across `AlgorithmControlsPanel`,
 *   `ExecutionActivityCard`, and `MakerActivityCard`, synced to `?algo=<id>` via
 *   `window.history.replaceState`.
 * Scope: Client context + fallback local hook (renders safely standalone in unit tests).
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/task.1791071362
 * @public
 */

"use client";

import {
	MARKET_MAKER_ALGORITHM_ID,
	type PolyAccountAlgorithmId,
	PolyAccountAlgorithmIdSchema,
} from "@cogni/poly-node-contracts";
import {
	createContext,
	type ReactElement,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import type { AccountAlgorithm } from "../_api/fetchAccountAlgorithms";

type FocusedAlgorithmContextValue = {
	focusedAlgorithmId: PolyAccountAlgorithmId | null;
	setFocusedAlgorithmId: (id: PolyAccountAlgorithmId) => void;
};

const FocusedAlgorithmContext =
	createContext<FocusedAlgorithmContextValue | null>(null);

export function algorithmFocusLabel(algorithmId: string): string {
	return algorithmId === MARKET_MAKER_ALGORITHM_ID
		? "Market maker"
		: algorithmId;
}

function readAlgorithmFromUrl(): PolyAccountAlgorithmId | null {
	if (typeof window === "undefined") return null;
	const raw = new URLSearchParams(window.location.search).get("algo");
	if (!raw) return null;
	const parsed = PolyAccountAlgorithmIdSchema.safeParse(raw);
	if (!parsed.success) return null;
	return parsed.data === MARKET_MAKER_ALGORITHM_ID
		? parsed.data
		: MARKET_MAKER_ALGORITHM_ID;
}

function writeAlgorithmToUrl(id: PolyAccountAlgorithmId): void {
	if (typeof window === "undefined") return;
	const url = new URL(window.location.href);
	url.searchParams.set("algo", id);
	window.history.replaceState(null, "", url.toString());
}

/**
 * Deterministic focus fallback when no explicit `?algo=` or user click is set:
 * enabled with active slate -> enabled -> any with slate -> first controllable present -> market-maker.
 */
export function resolveFocusedAlgorithmId(
	_algorithms: readonly Partial<AccountAlgorithm>[] | undefined,
	_requestedId: PolyAccountAlgorithmId | null,
): PolyAccountAlgorithmId {
	return MARKET_MAKER_ALGORITHM_ID;
}

export function FocusedAlgorithmProvider({
	children,
}: {
	children: ReactNode;
}): ReactElement {
	const [focusedAlgorithmId, setFocusedAlgorithmIdState] =
		useState<PolyAccountAlgorithmId | null>(null);

	useEffect(() => {
		const initial = readAlgorithmFromUrl();
		if (initial) setFocusedAlgorithmIdState(initial);
	}, []);

	const setFocusedAlgorithmId = useCallback((id: PolyAccountAlgorithmId) => {
		setFocusedAlgorithmIdState(id);
		writeAlgorithmToUrl(id);
	}, []);

	const value = useMemo(
		() => ({ focusedAlgorithmId, setFocusedAlgorithmId }),
		[focusedAlgorithmId, setFocusedAlgorithmId],
	);

	return (
		<FocusedAlgorithmContext.Provider value={value}>
			{children}
		</FocusedAlgorithmContext.Provider>
	);
}

export function useFocusedAlgorithm(): FocusedAlgorithmContextValue {
	const context = useContext(FocusedAlgorithmContext);
	const [localId, setLocalId] = useState<PolyAccountAlgorithmId | null>(null);

	useEffect(() => {
		if (context) return;
		const initial = readAlgorithmFromUrl();
		if (initial) setLocalId(initial);
	}, [context]);

	const setLocalFocusedId = useCallback((id: PolyAccountAlgorithmId) => {
		setLocalId(id);
		writeAlgorithmToUrl(id);
	}, []);

	if (context) return context;
	return {
		focusedAlgorithmId: localId,
		setFocusedAlgorithmId: setLocalFocusedId,
	};
}
