// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/runtime`
 * Purpose: Runtime barrel for `poly.weather-parity`. Slice 1 exports only the
 *   pinned planner digest; feed, runtime lane, and control loop land in Slice 2.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout,
 *   work/items/story.5077
 * @public
 */

export { WEATHER_PARITY_PLANNER_DIGEST } from "./planner-digest";
