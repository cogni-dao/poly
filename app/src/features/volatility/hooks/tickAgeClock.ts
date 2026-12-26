// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/hooks/tickAgeClock`
 * Purpose: Singleton shared ~30fps `requestAnimationFrame` clock driving leaf
 *   DOM `textContent` updates for continuous `-1.294s` data-age readouts with
 *   zero React re-renders per frame.
 * Scope: Browser singleton with pure `formatTickAge` helper. Pauses on
 *   `document.hidden` and removes all RAF/interval/visibility resources when
 *   the last subscriber unsubscribes. Falls back to 1s `setInterval` under
 *   `prefers-reduced-motion: reduce`.
 * Side-effects: lazy RAF/interval and `visibilitychange` listener while
 *   `listeners.size > 0`.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071347
 * @public
 */

const MIN_FRAME_MS = 32;
const REDUCED_MOTION_INTERVAL_MS = 1_000;

export type TickAgeListener = (nowMs: number, reducedMotion: boolean) => void;

export function formatTickAge(ageMs: number, reducedMotion: boolean): string {
	const safeMs = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
	if (safeMs >= 60_000) {
		const mins = Math.floor(safeMs / 60_000);
		return `-${mins}m+`;
	}
	if (reducedMotion) {
		const sec = Math.floor(safeMs / 1_000);
		return `-${sec}s`;
	}
	if (safeMs >= 10_000) {
		return `-${(safeMs / 1_000).toFixed(1)}s`;
	}
	return `-${(safeMs / 1_000).toFixed(3)}s`;
}

const listeners = new Set<TickAgeListener>();
let rafId: number | null = null;
let intervalId: ReturnType<typeof setInterval> | null = null;
let lastEmitPerfMs = 0;
let visibilityAttached = false;

function isHidden(): boolean {
	return (
		typeof document !== "undefined" && document.visibilityState === "hidden"
	);
}

function prefersReducedMotion(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

function notifyAll(reduced: boolean): void {
	const now = Date.now();
	for (const listener of listeners) {
		listener(now, reduced);
	}
}

function stopLoop(): void {
	if (rafId !== null && typeof cancelAnimationFrame === "function") {
		cancelAnimationFrame(rafId);
		rafId = null;
	}
	if (intervalId !== null) {
		clearInterval(intervalId);
		intervalId = null;
	}
}

function handleVisibilityChange(): void {
	if (listeners.size === 0) {
		stopLoop();
		return;
	}
	if (isHidden()) {
		stopLoop();
	} else {
		startLoop();
		notifyAll(prefersReducedMotion());
	}
}

function startLoop(): void {
	if (listeners.size === 0 || isHidden() || typeof window === "undefined") {
		return;
	}
	if (rafId !== null || intervalId !== null) return;

	const reduced = prefersReducedMotion();
	if (reduced || typeof requestAnimationFrame !== "function") {
		intervalId = setInterval(() => {
			if (listeners.size === 0 || isHidden()) {
				stopLoop();
				return;
			}
			notifyAll(true);
		}, REDUCED_MOTION_INTERVAL_MS);
		return;
	}

	lastEmitPerfMs = 0;
	const tick = (perfMs: number) => {
		if (listeners.size === 0 || isHidden()) {
			rafId = null;
			return;
		}
		if (lastEmitPerfMs === 0 || perfMs - lastEmitPerfMs >= MIN_FRAME_MS) {
			lastEmitPerfMs = perfMs;
			notifyAll(false);
		}
		rafId = requestAnimationFrame(tick);
	};
	rafId = requestAnimationFrame(tick);
}

export function subscribeTickAgeClock(listener: TickAgeListener): () => void {
	listeners.add(listener);
	if (!visibilityAttached && typeof document !== "undefined") {
		document.addEventListener("visibilitychange", handleVisibilityChange);
		visibilityAttached = true;
	}
	startLoop();
	listener(Date.now(), prefersReducedMotion());

	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			stopLoop();
			if (visibilityAttached && typeof document !== "undefined") {
				document.removeEventListener(
					"visibilitychange",
					handleVisibilityChange,
				);
				visibilityAttached = false;
			}
		}
	};
}

/** Test-only helper exposing active listener count without mutating state. */
export function getTickAgeSubscriberCount(): number {
	return listeners.size;
}
