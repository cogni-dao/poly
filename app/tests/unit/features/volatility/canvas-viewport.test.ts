// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	boxZoomViewport,
	computeAutoFitYDomain,
	computeNicePercentTicks,
	DEFAULT_CANVAS_VIEWPORT,
	formatPercentTick,
	isViewportZoomed,
	panViewport,
	resolveBoxZoomGesture,
	resolveVisibleXRange,
	zoomXAround,
	zoomYAround,
} from "@/features/volatility/utils/canvasViewport";

describe("canvasViewport", () => {
	it("computes crisp percentage ticks for full and zoomed Y spans", () => {
		expect(computeNicePercentTicks(0, 1, 6)).toEqual([0, 25, 50, 75, 100]);
		expect(computeNicePercentTicks(0.38, 0.56, 6)).toEqual([40, 45, 50, 55]);
		expect(computeNicePercentTicks(0.41, 0.44, 6)).toEqual([41, 42, 43, 44]);
		expect(formatPercentTick(42)).toBe("42%");
		expect(formatPercentTick(42.5)).toBe("42.5%");
	});

	it("auto-fits tight probability ranges with padding and minimum span", () => {
		const fit = computeAutoFitYDomain([0.42, 0.46, 0.44]);
		expect(fit.yMin).toBeLessThan(0.42);
		expect(fit.yMax).toBeGreaterThan(0.46);
		expect(fit.yMax - fit.yMin).toBeGreaterThanOrEqual(0.08 - 1e-6);

		expect(computeAutoFitYDomain([])).toEqual({ yMin: 0, yMax: 1 });
		const lowEdge = computeAutoFitYDomain([0.01, 0.02]);
		expect(lowEdge.yMin).toBe(0);
		expect(lowEdge.yMax).toBeCloseTo(0.08, 4);
	});

	it("zooms X around cursor timestamp and resets to null when back to full span", () => {
		const base = {
			dataFirstTs: 0,
			dataLastTs: 1_000_000,
			visFirstTs: 0,
			visLastTs: 1_000_000,
		};
		const zoomed = zoomXAround({
			...base,
			anchorTs: 800_000,
			scaleFactor: 0.5,
		});
		expect(zoomed.xStartMs).not.toBeNull();
		expect(zoomed.xEndMs).not.toBeNull();
		expect((zoomed.xEndMs ?? 0) - (zoomed.xStartMs ?? 0)).toBeCloseTo(
			500_000,
			-1,
		);
		// Anchor at 80% stays at 80% of the new window
		expect(
			(800_000 - (zoomed.xStartMs ?? 0)) /
				((zoomed.xEndMs ?? 1) - (zoomed.xStartMs ?? 0)),
		).toBeCloseTo(0.8, 3);

		const unzoomed = zoomXAround({
			dataFirstTs: 0,
			dataLastTs: 1_000_000,
			visFirstTs: zoomed.xStartMs ?? 0,
			visLastTs: zoomed.xEndMs ?? 1_000_000,
			anchorTs: 800_000,
			scaleFactor: 3,
		});
		expect(unzoomed).toEqual({ xStartMs: null, xEndMs: null });
	});

	it("zooms Y around cursor probability, pans both axes within bounds, and supports box zoom", () => {
		const yZoom = zoomYAround({
			yMin: 0,
			yMax: 1,
			anchorProb: 0.45,
			scaleFactor: 0.4,
		});
		expect(yZoom.yAuto).toBe(false);
		expect(yZoom.yMax - yZoom.yMin).toBeCloseTo(0.4, 4);
		expect((0.45 - yZoom.yMin) / (yZoom.yMax - yZoom.yMin)).toBeCloseTo(
			0.45,
			3,
		);

		const panned = panViewport({
			dataFirstTs: 0,
			dataLastTs: 1_000_000,
			visFirstTs: 200_000,
			visLastTs: 600_000,
			yMin: 0.3,
			yMax: 0.7,
			yAuto: false,
			dxPx: -100,
			dyPx: 50,
			histW: 400,
			plotH: 200,
		});
		expect(panned.xStartMs).toBeCloseTo(300_000, 1);
		expect(panned.xEndMs).toBeCloseTo(700_000, 1);
		expect(panned.yMin).toBeCloseTo(0.4, 4);
		expect(panned.yMax).toBeCloseTo(0.8, 4);

		const box = boxZoomViewport({
			visFirstTs: 0,
			visLastTs: 1_000_000,
			yMin: 0,
			yMax: 1,
			x0Frac: 0.25,
			x1Frac: 0.75,
			y0Frac: 0.2,
			y1Frac: 0.6,
		});
		expect(box.xStartMs).toBeCloseTo(250_000, 1);
		expect(box.xEndMs).toBeCloseTo(750_000, 1);
		expect(box.yMax).toBeCloseTo(0.8, 4);
		expect(box.yMin).toBeCloseTo(0.4, 4);
		expect(isViewportZoomed(box)).toBe(true);
		expect(isViewportZoomed(DEFAULT_CANVAS_VIEWPORT)).toBe(false);
		expect(isViewportZoomed({ ...DEFAULT_CANVAS_VIEWPORT, yAuto: true })).toBe(
			true,
		);
		expect(
			resolveVisibleXRange(
				{ xStartMs: 100_000, xEndMs: 400_000 },
				0,
				1_000_000,
			),
		).toEqual({ visFirstTs: 100_000, visLastTs: 400_000 });
	});

	it("resolveBoxZoomGesture distinguishes clicks, X-only, Y-only, and diagonal box drags", () => {
		const base = {
			padLeft: 10,
			padTop: 24,
			xSpanPx: 400,
			plotH: 200,
			visFirstTs: 0,
			visLastTs: 1_000_000,
			xStartMs: null,
			xEndMs: null,
			yMin: 0,
			yMax: 1,
			yAuto: false,
		};
		// Tiny accidental click ignored.
		expect(
			resolveBoxZoomGesture({
				...base,
				startX: 100,
				curX: 105,
				startY: 100,
				curY: 104,
			}),
		).toBeNull();
		// Wide horizontal drag zooms X only and preserves Y.
		const xOnly = resolveBoxZoomGesture({
			...base,
			startX: 110,
			curX: 310,
			startY: 100,
			curY: 106,
		});
		expect(xOnly?.xStartMs).toBeCloseTo(250_000, 1);
		expect(xOnly?.xEndMs).toBeCloseTo(750_000, 1);
		expect(xOnly?.yMin).toBe(0);
		expect(xOnly?.yMax).toBe(1);
		// Full-width horizontal drag while unzoomed stays null/null (not falsely zoomed).
		const fullWidth = resolveBoxZoomGesture({
			...base,
			startX: 10,
			curX: 410,
			startY: 100,
			curY: 106,
		});
		expect(fullWidth?.xStartMs).toBeNull();
		expect(fullWidth?.xEndMs).toBeNull();
		expect(fullWidth ? isViewportZoomed(fullWidth) : true).toBe(false);
		// Tall vertical drag zooms Y only and leaves X unzoomed (null).
		const yOnly = resolveBoxZoomGesture({
			...base,
			startX: 150,
			curX: 155,
			startY: 64,
			curY: 144,
		});
		expect(yOnly?.xStartMs).toBeNull();
		expect(yOnly?.xEndMs).toBeNull();
		expect(yOnly?.yMax).toBeCloseTo(0.8, 4);
		expect(yOnly?.yMin).toBeCloseTo(0.4, 4);
		// Diagonal drag zooms both axes.
		const diag = resolveBoxZoomGesture({
			...base,
			startX: 110,
			curX: 310,
			startY: 64,
			curY: 144,
		});
		expect(diag?.xStartMs).toBeCloseTo(250_000, 1);
		expect(diag?.yMax).toBeCloseTo(0.8, 4);
	});
});
