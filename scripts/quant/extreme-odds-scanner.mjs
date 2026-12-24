#!/usr/bin/env node
/**
 * Extreme-odds empirical scanner for resolved 2-outcome Polymarket sports markets.
 * Zero external dependencies — Node 22+ built-ins only.
 *
 * Example:
 *   node scripts/quant/extreme-odds-scanner.mjs \
 *     --min-volume=1000 --max-markets=3200 --window-days=21 \
 *     --out=.context/tmp/extreme-odds-cache/dataset.json
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const GAMMA_BASE = "https://gamma-api.polymarket.com";
const DATA_API_BASE = "https://data-api.polymarket.com";
const CLOB_BASE = "https://clob.polymarket.com";

const SMIEJ_SLUG = "itf-smiej1-makhlo1-2026-12-24";
const SMIEJ_CID = "0x015da22df75ef92b401bba74e23932fd65000000000000000000000000000000";

const STAGE_A_THRESHOLDS = [0.15, 0.12, 0.1, 0.09, 0.08, 0.07, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01];
const STAGE_B_THRESHOLDS = [0.12, 0.1, 0.09, 0.08, 0.07, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01];
const MAKER_DELAYS = [15, 30, 60];
const TAKER_FEE_RATE = 0.05; // Verified live via /clob-markets fd={r:0.05,e:1,to:true}; also sampled below.
const TAKER_FEE_EXP = 1;

const r6 = (x) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null);
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const thKey = (t) => t.toFixed(2);

function parseArgs(argv) {
	const opts = {
		minVolume: 1000,
		maxMarkets: 3200,
		windowDays: 21,
		maxPagesPerType: 60,
		types: ["moneyline", "spreads", "totals"],
		mlShare: 0.72,
		out: ".context/tmp/extreme-odds-cache/dataset.json",
		cacheDir: ".context/tmp/extreme-odds-cache",
		rps: 5,
		concurrency: 3,
		maxTradePages: 3,
		feeSample: 20,
		skipStageB: false,
		refreshDiscovery: false,
		stageBMinPregame: 0,
		stageBMinRem: 0,
		slugRegex: null,
		discoveryCacheFile: null,
	};
	for (const raw of argv) {
		if (raw === "--skip-stage-b") {
			opts.skipStageB = true;
			continue;
		}
		if (raw === "--refresh-discovery") {
			opts.refreshDiscovery = true;
			continue;
		}
		const m = raw.match(/^--([^=]+)=(.*)$/);
		if (!m) continue;
		const [, k, v] = m;
		switch (k) {
			case "min-volume":
				opts.minVolume = Number(v);
				break;
			case "max-markets":
				opts.maxMarkets = Number(v);
				break;
			case "window-days":
				opts.windowDays = Number(v);
				break;
			case "max-pages-per-type":
				opts.maxPagesPerType = Number(v);
				break;
			case "types":
				opts.types = v
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
				break;
			case "ml-share":
				opts.mlShare = Number(v);
				break;
			case "out":
				opts.out = v;
				break;
			case "cache-dir":
				opts.cacheDir = v;
				break;
			case "rps":
				opts.rps = Math.min(12, Math.max(1, Number(v)));
				break;
			case "concurrency":
				opts.concurrency = Math.min(6, Math.max(1, Number(v)));
				break;
			case "max-trade-pages":
				opts.maxTradePages = Math.max(1, Number(v));
				break;
			case "fee-sample":
				opts.feeSample = Math.max(0, Number(v));
				break;
			case "stage-b-min-pregame":
				opts.stageBMinPregame = Math.min(1, Math.max(0, Number(v)));
				break;
			case "stage-b-min-rem":
				opts.stageBMinRem = Math.min(1, Math.max(0, Number(v)));
				break;
			case "slug-regex":
				opts.slugRegex = v;
				break;
			case "discovery-cache-file":
				opts.discoveryCacheFile = v;
				break;
			default:
				throw new Error(`Unknown flag: ${raw}`);
		}
	}
	return opts;
}

function sleep(ms) {
	return new Promise((res) => setTimeout(res, ms));
}

function ensureDir(dir) {
	fs.mkdirSync(dir, { recursive: true });
}

function readJsonIfExists(file) {
	try {
		if (!fs.existsSync(file)) return null;
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function writeJsonAtomic(file, obj) {
	ensureDir(path.dirname(file));
	const tmp = `${file}.tmp.${process.pid}`;
	fs.writeFileSync(tmp, JSON.stringify(obj));
	fs.renameSync(tmp, file);
}

/**
 * Global token-spacing rate limiter with bounded concurrency.
 * Ensures uncached HTTP requests never exceed `rps` req/s or `concurrency` in-flight.
 */
class HttpClient {
	constructor(rps, concurrency) {
		this.intervalMs = 1000 / rps;
		this.concurrency = concurrency;
		this.active = 0;
		this.waiters = [];
		this.nextAt = 0;
		this.rateChain = Promise.resolve();
		this.stats = {
			requests: 0,
			ok: 0,
			retries: 0,
			http429: 0,
			http5xx: 0,
			http4xx: 0,
			netErrors: 0,
			byHost: {},
		};
	}

	async acquireSlot() {
		if (this.active < this.concurrency) {
			this.active++;
			return;
		}
		await new Promise((resolve) => this.waiters.push(resolve));
		this.active++;
	}

	releaseSlot() {
		this.active--;
		const next = this.waiters.shift();
		if (next) next();
	}

	async pace() {
		let release;
		const prev = this.rateChain;
		this.rateChain = new Promise((r) => {
			release = r;
		});
		await prev;
		const now = Date.now();
		const waitMs = Math.max(0, this.nextAt - now);
		this.nextAt = Math.max(now, this.nextAt) + this.intervalMs;
		release();
		if (waitMs > 0) await sleep(waitMs);
	}

	async fetchJson(url, { retries = 5, timeoutMs = 15000, allow404 = false } = {}) {
		const host = new URL(url).host;
		this.stats.byHost[host] = this.stats.byHost[host] || { requests: 0, errors: 0 };
		let lastErr = null;
		for (let attempt = 0; attempt <= retries; attempt++) {
			await this.acquireSlot();
			try {
				await this.pace();
				this.stats.requests++;
				this.stats.byHost[host].requests++;
				const res = await fetch(url, {
					signal: AbortSignal.timeout(timeoutMs),
					headers: { accept: "application/json", "user-agent": "poly-extreme-odds-scanner/1.0" },
				});
				if (res.status === 404 && allow404) {
					return { status: 404, data: null };
				}
				if (res.status === 429) {
					this.stats.http429++;
					const ra = res.headers.get("retry-after");
					let delay = Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 400;
					if (ra) {
						const num = Number(ra);
						if (Number.isFinite(num)) delay = Math.max(delay, num * 1000);
						else {
							const dt = Date.parse(ra);
							if (Number.isFinite(dt)) delay = Math.max(delay, dt - Date.now());
						}
					}
					lastErr = new Error(`HTTP 429 on ${url}`);
					if (attempt < retries) {
						this.stats.retries++;
						await sleep(delay);
						continue;
					}
					throw lastErr;
				}
				if (res.status >= 500) {
					this.stats.http5xx++;
					lastErr = new Error(`HTTP ${res.status} on ${url}`);
					if (attempt < retries) {
						this.stats.retries++;
						await sleep(Math.min(20000, 600 * 2 ** attempt) + Math.random() * 300);
						continue;
					}
					throw lastErr;
				}
				if (!res.ok) {
					this.stats.http4xx++;
					const body = await res.text().catch(() => "");
					throw new Error(`HTTP ${res.status} on ${url}: ${body.slice(0, 200)}`);
				}
				const json = await res.json();
				this.stats.ok++;
				return { status: res.status, data: json };
			} catch (err) {
				lastErr = err;
				const isHttp4xx = /^HTTP 4\d\d/.test(err?.message || "") && !/^HTTP 429/.test(err?.message || "");
				if (isHttp4xx) {
					this.stats.byHost[host].errors++;
					throw err;
				}
				if (!/^HTTP /.test(err?.message || "")) this.stats.netErrors++;
				if (attempt < retries) {
					this.stats.retries++;
					await sleep(Math.min(20000, 500 * 2 ** attempt) + Math.random() * 300);
					continue;
				}
				this.stats.byHost[host].errors++;
				throw lastErr;
			} finally {
				this.releaseSlot();
			}
		}
		throw lastErr || new Error(`Failed to fetch ${url}`);
	}
}

function parseIsoUtc(str) {
	if (!str || typeof str !== "string") return null;
	let s = str.trim();
	// Handle Postgres timestamp format: "2026-12-24 14:50:05.077+00"
	s = s.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, "$1T$2");
	s = s.replace(/([+-]\d{2})$/, "$1:00");
	s = s.replace(/\+00:00$/, "Z");
	const ms = Date.parse(s);
	return Number.isFinite(ms) ? ms / 1000 : null;
}

function parseJsonArray(val) {
	if (Array.isArray(val)) return val;
	if (typeof val === "string") {
		try {
			const parsed = JSON.parse(val);
			return Array.isArray(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}
	return null;
}

function deriveSportAndLeague(raw) {
	const ev = Array.isArray(raw.events) && raw.events[0] ? raw.events[0] : {};
	const slug = String(raw.slug || ev.slug || "").toLowerCase();
	const seriesSlug = String(ev.seriesSlug || "").toLowerCase();
	const prefix = slug.split("-")[0] || "";
	const league = seriesSlug || prefix || "unknown";
	const key = `${seriesSlug} ${prefix}`;

	const match = (re) => re.test(prefix) || re.test(seriesSlug);

	let sport = "other";
	if (
		match(
			/^(itf|atp|wta|utr|davis|bjk|tennis|grand-slam|challenger|wimbledon|roland|us-open|aus-open)$/,
		) ||
		seriesSlug.includes("tennis") && !seriesSlug.includes("table")
	) {
		sport = "tennis";
	} else if (
		match(/^(setka|setkameua|setkamemd|setkamepl|ttcup|ttelite|tt|wtt|ligapro|table-tennis)$/) ||
		key.includes("table-tennis") ||
		prefix.startsWith("setka") ||
		prefix.startsWith("tt-") ||
		prefix.startsWith("ttcup") ||
		prefix.startsWith("ttelite")
	) {
		sport = "table-tennis";
	} else if (
		match(
			/^(nba|wnba|cbb|cwbb|ncaab|ncaaw|ncaawb|bkcba|bkl|bkfr|bkde|bkjp|bkau|bkkor|bkes|bkit|bktr|bkbr|bkru|bkpl|bkar|bkcn|euroleague|eurocup|nbl|acb|bcl|fiba|gleague|g-league|lnb|aba|bsl|vtb|kbl|jbl|bbl|basketball)$/,
		) ||
		prefix.startsWith("bk") ||
		seriesSlug.includes("basketball") ||
		seriesSlug.includes("cbb") ||
		seriesSlug.includes("nba")
	) {
		sport = "basketball";
	} else if (
		match(
			/^(nhl|khl|ahl|shl|snhl|liiga|del|whl|ohl|qmjhl|iihf|mhl|vhl|echl|pwhl|czhl|nl|nla|hockey|hk|hky|ice|extraliga)$/,
		) ||
		prefix.startsWith("shl") ||
		prefix.startsWith("hk") ||
		seriesSlug.includes("hockey") ||
		seriesSlug.includes("nhl")
	) {
		sport = "hockey";
	} else if (
		match(/^(nfl|cfb|ncaaf|cfl|xfl|ufl|football)$/) ||
		seriesSlug.includes("nfl") ||
		seriesSlug.includes("cfb")
	) {
		sport = "football";
	} else if (
		match(
			/^(cs2|csgo|dota2|dota|dota-2|lol|val|valorant|sc2|rl|cod|r6|rainbow|ow|overwatch|hok|mlbb|pubg|apex|kog|wildrift|wr|hs|esports|honor-of-kings|counter-strike)$/,
		) ||
		prefix.startsWith("cs2") ||
		prefix.startsWith("dota") ||
		prefix.startsWith("lol") ||
		prefix.startsWith("val") ||
		seriesSlug.includes("esport")
	) {
		sport = "esports";
	} else if (
		prefix.startsWith("cric") ||
		match(/^(ipl|bbl|psl|cpl|t20|odi|sa20|ilt20|wpl|bpl|cricket|bwb|lpl|smat)$/) ||
		seriesSlug.includes("cricket")
	) {
		sport = "cricket";
	} else if (
		match(/^(mlb|npb|kbo|lmp|lidom|lvbp|cpbl|baseball|wbc|milb|winter-league)$/) ||
		seriesSlug.includes("baseball")
	) {
		sport = "baseball";
	} else if (
		match(/^(ufc|mma|pfl|bellator|boxing|box|one|onefc|one-fc|bkfc|cw|lfa)$/) ||
		seriesSlug.includes("boxing") ||
		seriesSlug.includes("ufc") ||
		seriesSlug.includes("mma")
	) {
		sport = "mma-boxing";
	} else if (
		match(
			/^(epl|ucl|uel|uecl|lal|laliga|bun|bundesliga|bl1|bl2|ser|sea|seriea|fl1|fr1|fr2|mls|ere|ered|nl1|es1|es2|it1|it2|pt1|por|sco|tur|tr1|gr1|be1|dk1|se1|no1|pl1|pol1|cze1|hun1|sui1|aut1|cro1|rou1|rus1|chn1|jp1|j1|j2|kor|k1|k2|aus|aleague|spl|saudi|uae1|egy1|ind1|isr1|efa|efl|fac|copa|bra|br1|arg|mex|ligamx|aseanc|afcon|concacaf|conmebol|uefa|fifa|wc|soccer|futbol|copa-del-rey|dfb|carabao|wsl|nwsl|uwcl|championship|elc|l1|l2|int|intl|friend|frend|wcq|unl|lib|sud|acl|afc|caf)$/,
		) ||
		/^(epl|ucl|uel|uecl|lal|bun|sea|fl1|mls|ere|efa|efl|fac|mex|arg|bra|por|sco|tur|jpn|kor|aus|uae|egy|sau|ind|isr|rus|chn|sui|aut|bel|den|swe|nor|pol|cze|hun|rou|cro|gre|ned|esp|ita|ger|fra|eng)/.test(
			prefix,
		) ||
		seriesSlug.includes("soccer") ||
		seriesSlug.includes("liga") ||
		seriesSlug.includes("premier") ||
		seriesSlug.includes("serie-a") ||
		seriesSlug.includes("bundesliga") ||
		seriesSlug.includes("ligue-1") ||
		seriesSlug.includes("champions-league")
	) {
		sport = "soccer";
	} else if (match(/^(golf|pga|dpwt|liv|lpga)$/)) {
		sport = "golf";
	} else if (match(/^(rugby|nrl|sr|urc|top14|premiership-rugby|handball|hb|vb|vbcl|volleyball|vnl)$/)) {
		sport = "other-team";
	}

	return { sport, league };
}

function normalizeMarket(raw, { isCaseStudy = false } = {}) {
	const outcomes = parseJsonArray(raw.outcomes);
	const clobTokenIds = parseJsonArray(raw.clobTokenIds);
	const outcomePricesRaw = parseJsonArray(raw.outcomePrices);
	const conditionId = raw.conditionId || null;
	if (!conditionId) return { status: "excluded_no_cid" };
	if (!outcomes || outcomes.length !== 2) return { status: "excluded_non_binary" };
	if (!clobTokenIds || clobTokenIds.length !== 2) return { status: "excluded_no_tokens" };

	const prices = outcomePricesRaw ? outcomePricesRaw.map((x) => Number(x)) : [];
	if (prices.length !== 2 || !prices.every((p) => Number.isFinite(p))) {
		return { status: "excluded_bad_prices" };
	}

	const volumeUsd = Number(raw.volumeNum ?? raw.volume ?? 0);
	const maxP = Math.max(prices[0], prices[1]);
	const minP = Math.min(prices[0], prices[1]);
	let winner = null;
	if (maxP >= 0.99 && minP <= 0.01) {
		winner = prices[0] >= 0.99 ? 0 : 1;
	} else if (!isCaseStudy) {
		return {
			status: "excluded_void_split",
			summary: {
				conditionId,
				slug: raw.slug,
				outcomePrices: prices,
				sportsMarketType: raw.sportsMarketType,
				volumeUsd: r2(volumeUsd),
				closedTime: raw.closedTime || null,
			},
		};
	} else {
		winner = prices[0] >= prices[1] ? 0 : 1;
	}

	const ev = Array.isArray(raw.events) && raw.events[0] ? raw.events[0] : {};
	const gameStartSec = parseIsoUtc(raw.gameStartTime);
	const closedSec = parseIsoUtc(raw.closedTime);
	const endDateSec = parseIsoUtc(raw.endDate);
	const hasGameStart = gameStartSec !== null;
	const closeGapHours = hasGameStart && closedSec !== null ? (closedSec - gameStartSec) / 3600 : null;
	const { sport, league } = deriveSportAndLeague(raw);
	const day = closedSec !== null ? new Date(closedSec * 1000).toISOString().slice(0, 10) : gameStartSec !== null ? new Date(gameStartSec * 1000).toISOString().slice(0, 10) : "unknown";

	return {
		status: "ok",
		market: {
			conditionId,
			slug: raw.slug || null,
			eventSlug: ev.slug || raw.slug || null,
			title: ev.title || raw.question || raw.slug || null,
			question: raw.question || null,
			sport,
			league,
			sportsMarketType: raw.sportsMarketType || "unknown",
			negRisk: Boolean(raw.negRisk),
			isYesNo: outcomes[0] === "Yes" && outcomes[1] === "No",
			outcomes: outcomes.map(String),
			clobTokenIds: clobTokenIds.map(String),
			volumeUsd: r2(volumeUsd),
			closed: Boolean(raw.closed),
			isCaseStudy,
			outcomePrices: prices.map(r4),
			winner,
			gameStartTime: raw.gameStartTime || null,
			closedTime: raw.closedTime || null,
			endDate: raw.endDate || null,
			gameStartSec: gameStartSec !== null ? Math.round(gameStartSec) : null,
			closedSec: closedSec !== null ? Math.round(closedSec) : null,
			endDateSec: endDateSec !== null ? Math.round(endDateSec) : null,
			hasGameStart,
			closeGapHours: closeGapHours !== null ? r2(closeGapHours) : null,
			hasDelayedClose: closeGapHours !== null ? closeGapHours > 12 : false,
			day,
		},
	};
}

function runStrideSample(items, quota) {
	if (items.length <= quota) return [...items];
	if (quota <= 0) return [];
	// Sort chronologically by closedSec then conditionId for deterministic uniform coverage across all days.
	const sorted = [...items].sort((a, b) => {
		const dt = (a.closedSec ?? 0) - (b.closedSec ?? 0);
		if (dt !== 0) return dt;
		return a.conditionId.localeCompare(b.conditionId);
	});
	const out = [];
	const step = sorted.length / quota;
	for (let i = 0; i < quota; i++) {
		const idx = Math.min(sorted.length - 1, Math.floor((i + 0.5) * step));
		out.push(sorted[idx]);
	}
	return out;
}

function incCount(map, key) {
	map[key] = (map[key] || 0) + 1;
}

function sortCountsDesc(map) {
	return Object.fromEntries(Object.entries(map).sort((a, b) => b[1] - a[1]));
}

async function discoverMarkets(http, opts) {
	const hash = crypto
		.createHash("sha1")
		.update(
			JSON.stringify({
				v: 1,
				minVolume: opts.minVolume,
				windowDays: opts.windowDays,
				maxPagesPerType: opts.maxPagesPerType,
				types: opts.types,
			}),
		)
		.digest("hex")
		.slice(0, 12);
	if (opts.discoveryCacheFile) {
		const cached = readJsonIfExists(opts.discoveryCacheFile);
		if (!cached || !Array.isArray(cached.clean)) {
			throw new Error(`Invalid or missing discovery cache file: ${opts.discoveryCacheFile}`);
		}
		console.log(`[discovery] Explicit cache file: ${opts.discoveryCacheFile} (${cached.clean.length} clean markets, 0 Gamma calls)`);
		return cached;
	}
	const cacheFile = path.join(opts.cacheDir, "raw", `discovery-${hash}.json`);
	if (!opts.refreshDiscovery) {
		const cached = readJsonIfExists(cacheFile);
		if (cached) {
			console.log(`[discovery] Cache hit: ${cacheFile} (${cached.clean.length} clean markets)`);
			return cached;
		}
	}

	const nowSec = Math.floor(Date.now() / 1000);
	const cutoffSec = nowSec - opts.windowDays * 86400;
	const seen = new Set();
	const clean = [];
	const voidExamples = [];
	const counts = {
		totalFetchedRaw: 0,
		duplicatesSkipped: 0,
		excludedLowVol: 0,
		excludedNoCid: 0,
		excludedNonBinary: 0,
		excludedNoTokens: 0,
		excludedBadPrices: 0,
		excludedVoidSplit: 0,
		pagesByType: {},
		oldestClosedByType: {},
		newestClosedByType: {},
	};

	for (const type of opts.types) {
		let cursor = null;
		let pages = 0;
		let stopReason = "max_pages";
		console.log(`[discovery] Scanning sports_market_types=${type}, minVol=${opts.minVolume}, cutoff=${new Date(cutoffSec * 1000).toISOString()}`);
		while (pages < opts.maxPagesPerType) {
			const params = new URLSearchParams({
				closed: "true",
				sports_market_types: type,
				volume_num_min: String(opts.minVolume),
				order: "closedTime",
				ascending: "false",
				limit: "100",
			});
			if (cursor) params.set("after_cursor", cursor);
			const url = `${GAMMA_BASE}/markets/keyset?${params.toString()}`;
			const { data } = await http.fetchJson(url);
			const rows = Array.isArray(data?.markets) ? data.markets : [];
			pages++;
			if (rows.length === 0) {
				stopReason = "empty_page";
				break;
			}
			let pageOldest = Infinity;
			let pageNewest = -Infinity;
			for (const raw of rows) {
				counts.totalFetchedRaw++;
				const cid = raw.conditionId;
				if (cid && seen.has(cid)) {
					counts.duplicatesSkipped++;
					continue;
				}
				if (cid) seen.add(cid);
				const vol = Number(raw.volumeNum ?? raw.volume ?? 0);
				if (!Number.isFinite(vol) || vol < opts.minVolume) {
					counts.excludedLowVol++;
					continue;
				}
				const norm = normalizeMarket(raw);
				if (norm.status === "ok") {
					const m = norm.market;
					if (m.closedSec !== null) {
						pageOldest = Math.min(pageOldest, m.closedSec);
						pageNewest = Math.max(pageNewest, m.closedSec);
						if (!counts.newestClosedByType[type] || m.closedSec > counts.newestClosedByType[type]) {
							counts.newestClosedByType[type] = m.closedSec;
						}
						if (!counts.oldestClosedByType[type] || m.closedSec < counts.oldestClosedByType[type]) {
							counts.oldestClosedByType[type] = m.closedSec;
						}
					}
					if (m.closedSec === null || m.closedSec >= cutoffSec) {
						clean.push(m);
					}
				} else if (norm.status === "excluded_no_cid") counts.excludedNoCid++;
				else if (norm.status === "excluded_non_binary") counts.excludedNonBinary++;
				else if (norm.status === "excluded_no_tokens") counts.excludedNoTokens++;
				else if (norm.status === "excluded_bad_prices") counts.excludedBadPrices++;
				else if (norm.status === "excluded_void_split") {
					counts.excludedVoidSplit++;
					if (voidExamples.length < 15) voidExamples.push(norm.summary);
				}
			}
			cursor = data?.next_cursor || null;
			if (!cursor) {
				stopReason = "no_cursor";
				break;
			}
			if (Number.isFinite(pageNewest) && pageNewest < cutoffSec) {
				stopReason = "reached_cutoff";
				break;
			}
			if (pages % 10 === 0) {
				console.log(`[discovery]   ${type} page ${pages}, oldest=${Number.isFinite(pageOldest) ? new Date(pageOldest * 1000).toISOString().slice(0, 16) : "?"}, cleanTotal=${clean.length}`);
			}
		}
		counts.pagesByType[type] = { pages, stopReason };
		console.log(`[discovery] Done ${type}: pages=${pages} (${stopReason}), cleanTotal=${clean.length}`);
	}

	const payload = { fetchedAt: new Date().toISOString(), cutoffSec, counts, voidExamples, clean };
	writeJsonAtomic(cacheFile, payload);
	return payload;
}

async function fetchSmiejMarket(http, opts) {
	const cacheFile = path.join(opts.cacheDir, "raw", "smiej-market.json");
	let raw = readJsonIfExists(cacheFile);
	if (!raw) {
		const { data } = await http.fetchJson(`${GAMMA_BASE}/markets?slug=${SMIEJ_SLUG}`);
		raw = Array.isArray(data) ? data[0] : null;
		if (!raw) {
			const alt = await http.fetchJson(`${GAMMA_BASE}/markets?closed=true&slug=${SMIEJ_SLUG}`);
			raw = Array.isArray(alt.data) ? alt.data[0] : null;
		}
		if (!raw) throw new Error(`Failed to fetch Smiej market ${SMIEJ_SLUG}`);
		writeJsonAtomic(cacheFile, raw);
	}
	const norm = normalizeMarket(raw, { isCaseStudy: true });
	if (norm.status !== "ok") {
		throw new Error(`Failed to normalize Smiej market: ${norm.status}`);
	}
	return { raw, market: norm.market };
}

function selectMarkets(clean, opts) {
	if (clean.length <= opts.maxMarkets) return [...clean];
	const byType = new Map();
	for (const m of clean) {
		const list = byType.get(m.sportsMarketType) || [];
		list.push(m);
		byType.set(m.sportsMarketType, list);
	}
	const selected = [];
	const mlList = byType.get("moneyline") || [];
	const otherTypes = [...byType.keys()].filter((t) => t !== "moneyline");
	const mlTarget = otherTypes.length === 0 ? opts.maxMarkets : Math.min(mlList.length, Math.round(opts.maxMarkets * opts.mlShare));
	selected.push(...runStrideSample(mlList, mlTarget));

	let remaining = opts.maxMarkets - selected.length;
	const otherPool = otherTypes.map((t) => ({ type: t, list: byType.get(t) || [] }));
	const totalOtherAvail = otherPool.reduce((s, x) => s + x.list.length, 0);
	let allocated = 0;
	for (let i = 0; i < otherPool.length; i++) {
		const x = otherPool[i];
		const quota =
			i === otherPool.length - 1
				? remaining - allocated
				: Math.min(x.list.length, Math.round((remaining * x.list.length) / Math.max(1, totalOtherAvail)));
		const picked = runStrideSample(x.list, quota);
		selected.push(...picked);
		allocated += picked.length;
	}
	// If any bucket under-filled, top up from remaining unselected markets deterministically.
	if (selected.length < opts.maxMarkets) {
		const used = new Set(selected.map((m) => m.conditionId));
		const leftover = clean.filter((m) => !used.has(m.conditionId));
		selected.push(...runStrideSample(leftover, opts.maxMarkets - selected.length));
	}
	return selected;
}

async function fetchPricesHistory(http, opts, market) {
	const tok0 = market.clobTokenIds[0];
	const cacheFile = path.join(opts.cacheDir, "raw", "prices", `${tok0}.json`);
	const cached = readJsonIfExists(cacheFile);
	if (cached) return { cached: true, payload: cached };

	const nowSec = Math.floor(Date.now() / 1000);
	let fallbackWindow = false;
	let windowClamped = false;
	let url;
	if (market.hasGameStart) {
		let start = market.gameStartSec - 3600;
		let end = (market.closedSec ?? nowSec) + 600;
		if (end <= start) {
			fallbackWindow = true;
			url = `${DATA_API_BASE}/v2/prices-history?token_id=${encodeURIComponent(tok0)}&interval=1w`;
		} else {
			if (end - start > 48 * 3600) {
				end = start + 48 * 3600;
				windowClamped = true;
			}
			url = `${DATA_API_BASE}/v2/prices-history?token_id=${encodeURIComponent(tok0)}&start=${start}&end=${end}`;
		}
	} else {
		fallbackWindow = true;
		url = `${DATA_API_BASE}/v2/prices-history?token_id=${encodeURIComponent(tok0)}&interval=1w`;
	}

	const { data } = await http.fetchJson(url);
	const rawPts = Array.isArray(data?.data) ? data.data : [];
	const payload = {
		tokenId: tok0,
		url,
		fallbackWindow,
		windowClamped,
		data: rawPts.map((pt) => ({
			timestamp: Number(pt.timestamp),
			price: Number(pt.price),
			resolution_seconds: Number(pt.resolution_seconds ?? 0),
		})),
	};
	writeJsonAtomic(cacheFile, payload);
	return { cached: false, payload };
}

function analyzeStageA(market, payload) {
	const pts = (Array.isArray(payload?.data) ? payload.data : [])
		.filter((pt) => Number.isFinite(pt.timestamp) && Number.isFinite(pt.price) && pt.price >= 0 && pt.price <= 1)
		.sort((a, b) => a.timestamp - b.timestamp);

	const fallbackWindow = Boolean(payload?.fallbackWindow);
	const windowClamped = Boolean(payload?.windowClamped);
	if (pts.length === 0) {
		return {
			ok: true,
			fallbackWindow,
			windowClamped,
			pointCount: 0,
			inGamePointCount: 0,
			resSec: null,
			pregameP0: null,
			pregameLookbackSec: null,
			minP0: null,
			minP1: null,
			minP0Ts: null,
			minP1Ts: null,
			lastNonExtremeTs: null,
			hit12: false,
			hits0: {},
			hits1: {},
		};
	}

	const lastPtTs = pts[pts.length - 1].timestamp;
	const effectiveEndSec = market.closedSec ?? lastPtTs + 60;
	const startBound = market.hasGameStart ? market.gameStartSec : -Infinity;
	const endBound = market.closedSec !== null ? market.closedSec - 60 : Infinity;

	let pregameP0 = null;
	let pregameLookbackSec = null;
	if (market.hasGameStart) {
		for (let i = pts.length - 1; i >= 0; i--) {
			const pt = pts[i];
			if (pt.timestamp <= market.gameStartSec && pt.timestamp >= market.gameStartSec - 7200) {
				pregameP0 = r6(pt.price);
				pregameLookbackSec = Math.round(market.gameStartSec - pt.timestamp);
				break;
			}
		}
	}

	let minP0 = Infinity;
	let minP0Ts = null;
	let minP1 = Infinity;
	let minP1Ts = null;
	let lastNonExtremeTs = null;
	let inGamePointCount = 0;
	let minPosRes = Infinity;
	const hits0 = {};
	const hits1 = {};
	const denom = market.hasGameStart && effectiveEndSec > market.gameStartSec ? effectiveEndSec - market.gameStartSec : null;

	for (const pt of pts) {
		if (pt.resolution_seconds > 0 && pt.resolution_seconds < minPosRes) {
			minPosRes = pt.resolution_seconds;
		}
		if (!(pt.timestamp > startBound && pt.timestamp < endBound)) continue;
		inGamePointCount++;
		const p0 = pt.price;
		const p1 = 1 - p0;
		if (p0 >= 0.02 && p0 <= 0.98) lastNonExtremeTs = pt.timestamp;
		if (p0 < minP0) {
			minP0 = p0;
			minP0Ts = pt.timestamp;
		}
		if (p1 < minP1) {
			minP1 = p1;
			minP1Ts = pt.timestamp;
		}
		const elapsedMin = market.hasGameStart ? r2((pt.timestamp - market.gameStartSec) / 60) : null;
		const remFrac = denom ? r4((effectiveEndSec - pt.timestamp) / denom) : null;
		for (const th of STAGE_A_THRESHOLDS) {
			const k = thKey(th);
			if (!hits0[k] && p0 <= th) {
				hits0[k] = { t: pt.timestamp, p: r6(p0), elapsedMin, remFrac };
			}
			if (!hits1[k] && p1 <= th) {
				hits1[k] = { t: pt.timestamp, p: r6(p1), elapsedMin, remFrac };
			}
		}
	}

	if (!Number.isFinite(minPosRes)) minPosRes = null;
	const outMinP0 = Number.isFinite(minP0) ? r6(minP0) : null;
	const outMinP1 = Number.isFinite(minP1) ? r6(minP1) : null;
	return {
		ok: true,
		fallbackWindow,
		windowClamped,
		pointCount: pts.length,
		inGamePointCount,
		resSec: minPosRes,
		pregameP0,
		pregameLookbackSec,
		minP0: outMinP0,
		minP1: outMinP1,
		minP0Ts,
		minP1Ts,
		lastNonExtremeTs,
		hit12: (outMinP0 !== null && outMinP0 <= 0.12) || (outMinP1 !== null && outMinP1 <= 0.12),
		hits0,
		hits1,
	};
}

function compactTrade(tr) {
	return {
		t: Number(tr.timestamp),
		oi: Number(tr.outcome_index),
		side: String(tr.side || "").toUpperCase(),
		p: Number(tr.price),
		sz: Number(tr.size),
		w: tr.proxy_wallet || null,
		tx: tr.transaction_hash || null,
		tok: tr.token_id || null,
	};
}

async function fetchTrades(http, opts, market, { maxPages = opts.maxTradePages, cacheSuffix = "" } = {}) {
	const cid = market.conditionId;
	const cacheFile = path.join(opts.cacheDir, "raw", "trades", `${cid}${cacheSuffix}.json`);
	const cached = readJsonIfExists(cacheFile);
	if (cached) return { cached: true, payload: cached };

	let cursor = null;
	let pagesFetched = 0;
	let truncated = false;
	const seen = new Set();
	const trades = [];

	while (pagesFetched < maxPages) {
		const params = new URLSearchParams({ condition: cid, limit: "1000" });
		if (cursor) params.set("cursor", cursor);
		const url = `${DATA_API_BASE}/v2/trades?${params.toString()}`;
		const { data } = await http.fetchJson(url);
		const rows = Array.isArray(data?.data) ? data.data : [];
		pagesFetched++;
		for (const row of rows) {
			const c = compactTrade(row);
			if (!Number.isFinite(c.t) || !Number.isFinite(c.p) || !Number.isFinite(c.sz)) continue;
			if (c.oi !== 0 && c.oi !== 1) continue;
			if (c.p < 0 || c.p > 1 || c.sz <= 0) continue;
			const key = `${c.tx}|${c.oi}|${c.side}|${c.p}|${c.sz}|${c.t}`;
			if (seen.has(key)) continue;
			seen.add(key);
			trades.push(c);
		}
		const pag = data?.pagination || {};
		const nextCursor = pag.next_cursor ?? data?.next_cursor ?? null;
		const hasMore = Boolean(pag.has_more ?? nextCursor);
		if (!hasMore || !nextCursor || rows.length === 0) {
			truncated = false;
			break;
		}
		cursor = nextCursor;
		if (pagesFetched >= maxPages) {
			truncated = true;
		}
	}

	trades.sort((a, b) => a.t - b.t || (a.tx || "").localeCompare(b.tx || ""));
	const payload = { conditionId: cid, pagesFetched, truncated, count: trades.length, data: trades };
	writeJsonAtomic(cacheFile, payload);
	return { cached: false, payload };
}

function analyzeSideThresholdTrades(trades, startIdx, endBound, targetSide, th, market, effectiveEndSec) {
	// Find first in-game trade with pSide <= th
	let triggerIdx = -1;
	for (let i = startIdx; i < trades.length; i++) {
		const tr = trades[i];
		if (tr.t >= endBound) break;
		const pSide = targetSide === 0 ? tr.p0 : tr.p1;
		if (pSide <= th) {
			triggerIdx = i;
			break;
		}
	}
	if (triggerIdx === -1) return null;

	const tr0 = trades[triggerIdx];
	const t0 = tr0.t;
	const p0 = targetSide === 0 ? tr0.p0 : tr0.p1;
	const denom = market.hasGameStart && effectiveEndSec > market.gameStartSec ? effectiveEndSec - market.gameStartSec : null;
	const elapsedMin = market.hasGameStart ? r2((t0 - market.gameStartSec) / 60) : null;
	const remFrac = denom ? r4((effectiveEndSec - t0) / denom) : null;

	// Maker simulation for delays [15, 30, 60]
	const maker = {};
	for (const delay of MAKER_DELAYS) {
		const minT = t0 + delay;
		let volLeUsd = 0;
		let volLtUsd = 0;
		let sharesLe = 0;
		let sharesLt = 0;
		let passiveLeUsd = 0;
		let passiveLtUsd = 0;
		let firstFill1UsdLeTs = null;
		let firstFill5UsdLeTs = null;
		let firstFill1UsdLtTs = null;
		let firstFill5UsdLtTs = null;
		let firstFill1UsdPassiveLeTs = null;
		let firstFill1UsdPassiveLtTs = null;
		let throughMinPrice = null;

		for (let i = triggerIdx + 1; i < trades.length; i++) {
			const tr = trades[i];
			if (tr.t >= endBound) break;
			if (tr.t < minT) continue;
			const pSide = targetSide === 0 ? tr.p0 : tr.p1;
			// Dollar outlay in the underdog outcome = shares * pSide.
			const notional = tr.sz * pSide;
			const isPassiveHit = (tr.oi === targetSide && tr.side === "SELL") || (tr.oi !== targetSide && tr.side === "BUY");

			if (pSide <= p0) {
				volLeUsd += notional;
				sharesLe += tr.sz;
				if (firstFill1UsdLeTs === null && volLeUsd >= 1.0) firstFill1UsdLeTs = tr.t;
				if (firstFill5UsdLeTs === null && volLeUsd >= 5.0) firstFill5UsdLeTs = tr.t;
				if (isPassiveHit) {
					passiveLeUsd += notional;
					if (firstFill1UsdPassiveLeTs === null && passiveLeUsd >= 1.0) firstFill1UsdPassiveLeTs = tr.t;
				}
			}
			if (pSide < p0) {
				volLtUsd += notional;
				sharesLt += tr.sz;
				if (throughMinPrice === null || pSide < throughMinPrice) throughMinPrice = pSide;
				if (firstFill1UsdLtTs === null && volLtUsd >= 1.0) firstFill1UsdLtTs = tr.t;
				if (firstFill5UsdLtTs === null && volLtUsd >= 5.0) firstFill5UsdLtTs = tr.t;
				if (isPassiveHit) {
					passiveLtUsd += notional;
					if (firstFill1UsdPassiveLtTs === null && passiveLtUsd >= 1.0) firstFill1UsdPassiveLtTs = tr.t;
				}
			}
		}

		maker[String(delay)] = {
			touchFilled1Usd: volLeUsd >= 1.0,
			touchFilled5Usd: volLeUsd >= 5.0,
			throughFilled1Usd: volLtUsd >= 1.0,
			throughFilled5Usd: volLtUsd >= 5.0,
			passiveTouchFilled1Usd: passiveLeUsd >= 1.0,
			passiveThroughFilled1Usd: passiveLtUsd >= 1.0,
			volLeUsd: r4(volLeUsd),
			volLtUsd: r4(volLtUsd),
			sharesLe: r2(sharesLe),
			sharesLt: r2(sharesLt),
			passiveLeUsd: r4(passiveLeUsd),
			passiveLtUsd: r4(passiveLtUsd),
			firstFill1UsdLeTs,
			firstFill5UsdLeTs,
			firstFill1UsdLtTs,
			firstFill5UsdLtTs,
			firstFill1UsdPassiveLeTs,
			firstFill1UsdPassiveLtTs,
			throughMinPrice: throughMinPrice !== null ? r6(throughMinPrice) : null,
		};
	}

	// Taker simulation in [t0, t0 + 60] and strictly after [t0 + 1, t0 + 60]
	let firstAfter = null;
	let firstAfterCap2c = null;
	let pvUnderT = 0;
	let szUnderT = 0;
	let usdUnderT = 0;
	let cntUnderT = 0;
	let pvAfterUnderT = 0;
	let szAfterUnderT = 0;
	let pvAfterAll = 0;
	let szAfterAll = 0;

	for (let i = triggerIdx; i < trades.length; i++) {
		const tr = trades[i];
		if (tr.t >= endBound) break;
		if (tr.t > t0 + 60) break;
		const pSide = targetSide === 0 ? tr.p0 : tr.p1;
		const notional = tr.sz * pSide;
		if (pSide <= th) {
			pvUnderT += pSide * tr.sz;
			szUnderT += tr.sz;
			usdUnderT += notional;
			cntUnderT++;
		}
		if (tr.t >= t0 + 1) {
			pvAfterAll += pSide * tr.sz;
			szAfterAll += tr.sz;
			if (pSide <= th) {
				pvAfterUnderT += pSide * tr.sz;
				szAfterUnderT += tr.sz;
			}
			const feePerShare = TAKER_FEE_RATE * (pSide * (1 - pSide)) ** TAKER_FEE_EXP;
			if (firstAfter === null) {
				firstAfter = {
					t: tr.t,
					dt: tr.t - t0,
					pFill: r6(pSide),
					feePerShare: r6(feePerShare),
					oi: tr.oi,
					side: tr.side,
					size: r4(tr.sz),
					notional: r4(notional),
				};
			}
			if (firstAfterCap2c === null && pSide <= th + 0.02) {
				firstAfterCap2c = {
					t: tr.t,
					dt: tr.t - t0,
					pFill: r6(pSide),
					feePerShare: r6(feePerShare),
					oi: tr.oi,
					side: tr.side,
					size: r4(tr.sz),
					notional: r4(notional),
				};
			}
		}
	}

	return {
		t0,
		p0: r6(p0),
		size0: r4(tr0.sz),
		notional0: r4(tr0.sz * p0),
		oi0: tr0.oi,
		side0: tr0.side,
		elapsedMin,
		remFrac,
		maker,
		taker: {
			firstAfter,
			firstAfterCap2c,
			vwapUnderT: szUnderT > 0 ? r6(pvUnderT / szUnderT) : null,
			totalSharesUnderT: r2(szUnderT),
			totalUsdUnderT: r4(usdUnderT),
			printCountUnderT: cntUnderT,
			vwapAfterUnderT: szAfterUnderT > 0 ? r6(pvAfterUnderT / szAfterUnderT) : null,
			totalSharesAfterUnderT: r2(szAfterUnderT),
			vwapAfterAll: szAfterAll > 0 ? r6(pvAfterAll / szAfterAll) : null,
		},
	};
}

function analyzeStageB(market, payload) {
	const raw = Array.isArray(payload?.data) ? payload.data : [];
	const trades = raw.map((tr) => {
		const p0 = tr.oi === 0 ? tr.p : 1 - tr.p;
		return { ...tr, p0, p1: 1 - p0 };
	});

	if (trades.length === 0) {
		return {
			ok: true,
			hasTrades: false,
			tradeCount: 0,
			pagesFetched: payload?.pagesFetched ?? 0,
			tradesTruncated: Boolean(payload?.truncated),
			inGameTradeCount: 0,
			firstTradeTs: null,
			lastTradeTs: null,
			tradesCoverStart: false,
			lastNonExtremeTradeTs: null,
			pregameClosingTradeP0: null,
			pregameTradeLookbackSec: null,
			minTradeP0: null,
			minTradeP1: null,
			minTradeP0Ts: null,
			minTradeP1Ts: null,
			hits0: {},
			hits1: {},
		};
	}

	const firstTradeTs = trades[0].t;
	const lastTradeTs = trades[trades.length - 1].t;
	const effectiveEndSec = market.closedSec ?? lastTradeTs + 60;
	const startBound = market.hasGameStart ? market.gameStartSec : -Infinity;
	const endBound = market.closedSec !== null ? market.closedSec - 60 : Infinity;

	let pregameClosingTradeP0 = null;
	let pregameTradeLookbackSec = null;
	if (market.hasGameStart) {
		for (let i = trades.length - 1; i >= 0; i--) {
			const tr = trades[i];
			if (tr.t <= market.gameStartSec && tr.t >= market.gameStartSec - 14400) {
				pregameClosingTradeP0 = r6(tr.p0);
				pregameTradeLookbackSec = Math.round(market.gameStartSec - tr.t);
				break;
			}
		}
	}

	let startIdx = trades.length;
	let inGameTradeCount = 0;
	let minTradeP0 = Infinity;
	let minTradeP1 = Infinity;
	let minTradeP0Ts = null;
	let minTradeP1Ts = null;
	let lastNonExtremeTradeTs = null;
	for (let i = 0; i < trades.length; i++) {
		const tr = trades[i];
		if (!(tr.t > startBound && tr.t < endBound)) continue;
		if (startIdx === trades.length) startIdx = i;
		inGameTradeCount++;
		if (tr.p0 >= 0.02 && tr.p0 <= 0.98) lastNonExtremeTradeTs = tr.t;
		if (tr.p0 < minTradeP0) {
			minTradeP0 = tr.p0;
			minTradeP0Ts = tr.t;
		}
		if (tr.p1 < minTradeP1) {
			minTradeP1 = tr.p1;
			minTradeP1Ts = tr.t;
		}
	}

	const hits0 = {};
	const hits1 = {};
	if (startIdx < trades.length) {
		for (const th of STAGE_B_THRESHOLDS) {
			const k = thKey(th);
			const h0 = analyzeSideThresholdTrades(trades, startIdx, endBound, 0, th, market, effectiveEndSec);
			if (h0) hits0[k] = h0;
			const h1 = analyzeSideThresholdTrades(trades, startIdx, endBound, 1, th, market, effectiveEndSec);
			if (h1) hits1[k] = h1;
		}
	}

	return {
		ok: true,
		hasTrades: true,
		tradeCount: trades.length,
		pagesFetched: payload?.pagesFetched ?? 0,
		tradesTruncated: Boolean(payload?.truncated),
		inGameTradeCount,
		firstTradeTs,
		lastTradeTs,
		tradesCoverStart: market.hasGameStart ? firstTradeTs <= market.gameStartSec || !payload?.truncated : !payload?.truncated,
		lastNonExtremeTradeTs,
		pregameClosingTradeP0,
		pregameTradeLookbackSec,
		minTradeP0: Number.isFinite(minTradeP0) ? r6(minTradeP0) : null,
		minTradeP1: Number.isFinite(minTradeP1) ? r6(minTradeP1) : null,
		minTradeP0Ts,
		minTradeP1Ts,
		hits0,
		hits1,
	};
}

async function sampleClobFeeSchedules(http, opts, markets, smiejMarket) {
	const picks = [];
	const seenCid = new Set();
	const addPick = (m) => {
		if (!m || seenCid.has(m.conditionId)) return;
		seenCid.add(m.conditionId);
		picks.push(m);
	};
	addPick(smiejMarket);

	// Stratified: one per distinct (sport) first, then spreads/totals, then fill up to feeSample.
	const bySport = new Map();
	for (const m of markets) {
		if (!bySport.has(m.sport)) bySport.set(m.sport, []);
		bySport.get(m.sport).push(m);
	}
	for (const list of bySport.values()) {
		if (picks.length >= opts.feeSample) break;
		addPick(list[0]);
	}
	for (const mt of ["spreads", "totals"]) {
		const m = markets.find((x) => x.sportsMarketType === mt && !seenCid.has(x.conditionId));
		if (m && picks.length < opts.feeSample) addPick(m);
	}
	for (const m of markets) {
		if (picks.length >= opts.feeSample) break;
		addPick(m);
	}

	const results = [];
	let smiejClobRaw = null;
	for (const m of picks) {
		const cacheFile = path.join(opts.cacheDir, "raw", "clob", `${m.conditionId}.json`);
		let raw = readJsonIfExists(cacheFile);
		let errMsg = null;
		if (!raw) {
			try {
				const resp = await http.fetchJson(`${CLOB_BASE}/clob-markets/${m.conditionId}`, { allow404: true });
				raw = resp.data;
				if (raw) writeJsonAtomic(cacheFile, raw);
				else errMsg = "404";
			} catch (err) {
				errMsg = err?.message || String(err);
			}
		}
		if (m.conditionId === SMIEJ_CID) smiejClobRaw = raw;
		results.push({
			conditionId: m.conditionId,
			slug: m.slug,
			sport: m.sport,
			league: m.league,
			sportsMarketType: m.sportsMarketType,
			fd: raw?.fd ?? null,
			feesEnabled: raw?.fees_enabled ?? null,
			error: errMsg,
		});
	}
	return { results, smiejClobRaw };
}

async function runPool(items, concurrency, fn) {
	let idx = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (true) {
			const i = idx++;
			if (i >= items.length) break;
			await fn(items[i], i);
		}
	});
	await Promise.all(workers);
}

function summarizeFeeSample(results) {
	const byFd = {};
	let errors = 0;
	let withFd = 0;
	let withoutFd = 0;
	for (const r of results) {
		if (r.error) {
			errors++;
			continue;
		}
		if (r.fd) {
			withFd++;
			const k = JSON.stringify(r.fd);
			byFd[k] = (byFd[k] || 0) + 1;
		} else {
			withoutFd++;
		}
	}
	return { sampled: results.length, withFd, withoutFd, errors, byFd, samples: results };
}

function verifySmiejOrientation(rawTrades, smiejMarket) {
	const oi0Prices = [];
	const oi1Prices = [];
	let minP0Trade = null;
	let maxOi1Trade = null;
	let minOi0Trade = null;
	let endOi0 = [];
	let endOi1 = [];
	for (const tr of rawTrades) {
		const p0 = tr.oi === 0 ? tr.p : 1 - tr.p;
		if (tr.oi === 0) {
			oi0Prices.push(tr.p);
			if (!minOi0Trade || tr.p < minOi0Trade.p) minOi0Trade = tr;
		} else {
			oi1Prices.push(tr.p);
			if (!maxOi1Trade || tr.p > maxOi1Trade.p) maxOi1Trade = tr;
		}
		if (!minP0Trade || p0 < minP0Trade.p0) minP0Trade = { ...tr, p0, p1: 1 - p0 };
	}
	const lastTs = rawTrades.length > 0 ? rawTrades[rawTrades.length - 1].t : 0;
	for (const tr of rawTrades) {
		if (tr.t >= lastTs - 900) {
			if (tr.oi === 0) endOi0.push(tr.p);
			else endOi1.push(tr.p);
		}
	}
	const avg = (arr) => (arr.length ? r4(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
	return {
		outcomes: smiejMarket.outcomes,
		outcomePrices: smiejMarket.outcomePrices,
		winnerIndex: smiejMarket.winner,
		winnerName: smiejMarket.outcomes[smiejMarket.winner],
		totalTrades: rawTrades.length,
		oi0Count: oi0Prices.length,
		oi1Count: oi1Prices.length,
		minOi0Trade: minOi0Trade ? { t: minOi0Trade.t, iso: new Date(minOi0Trade.t * 1000).toISOString(), side: minOi0Trade.side, p: r6(minOi0Trade.p), sz: r4(minOi0Trade.sz) } : null,
		maxOi1Trade: maxOi1Trade ? { t: maxOi1Trade.t, iso: new Date(maxOi1Trade.t * 1000).toISOString(), side: maxOi1Trade.side, p: r6(maxOi1Trade.p), impliedP0: r6(1 - maxOi1Trade.p), sz: r4(maxOi1Trade.sz) } : null,
		minImpliedP0Trade: minP0Trade ? { t: minP0Trade.t, iso: new Date(minP0Trade.t * 1000).toISOString(), oi: minP0Trade.oi, side: minP0Trade.side, rawP: r6(minP0Trade.p), p0: r6(minP0Trade.p0), sz: r4(minP0Trade.sz), notional0: r4(minP0Trade.sz * minP0Trade.p0) } : null,
		final15mMeanOi0Price: avg(endOi0),
		final15mMeanOi1Price: avg(endOi1),
		orientationFormula: "p_out0 = (outcome_index === 0) ? price : (1 - price)",
		orientationConsistentWithWinner:
			(avg(endOi0) === null || avg(endOi0) > 0.95) && (avg(endOi1) === null || avg(endOi1) < 0.05),
	};
}

async function main() {
	const tStart = Date.now();
	const opts = parseArgs(process.argv.slice(2));
	ensureDir(opts.cacheDir);
	ensureDir(path.join(opts.cacheDir, "raw", "prices"));
	ensureDir(path.join(opts.cacheDir, "raw", "trades"));
	ensureDir(path.join(opts.cacheDir, "raw", "clob"));

	console.log(`[start] opts=${JSON.stringify(opts)}`);
	const http = new HttpClient(opts.rps, opts.concurrency);

	// 1. Discovery
	const discovery = await discoverMarkets(http, opts);
	const slugRe = opts.slugRegex ? new RegExp(opts.slugRegex, "i") : null;
	const filteredClean = slugRe ? discovery.clean.filter((m) => slugRe.test(String(m.slug || ""))) : discovery.clean;
	const selected = selectMarkets(filteredClean, opts);
	const sportCoverageBefore = {};
	for (const m of filteredClean) incCount(sportCoverageBefore, m.sport);

	// 2. Explicitly fetch motivating case study (Smiej) unless running a targeted cache-file census
	const includeSmiej = !opts.discoveryCacheFile;
	const smiej = includeSmiej ? await fetchSmiejMarket(http, opts) : null;
	const alreadyHasSmiej = smiej ? selected.some((m) => m.conditionId === smiej.market.conditionId) : true;
	const workMarkets = smiej && !alreadyHasSmiej ? [...selected, smiej.market] : selected;

	console.log(`[select] universe=${discovery.clean.length}, filtered=${filteredClean.length}, selected=${selected.length}, workMarkets=${workMarkets.length} (smiej=${includeSmiej ? (alreadyHasSmiej ? "already_present" : "added") : "skipped"})`);

	// 3. Fee schedule sample
	const feeSampleRes =
		opts.feeSample > 0
			? await sampleClobFeeSchedules(http, opts, selected, smiej?.market ?? null)
			: { results: [], smiejClobRaw: null };
	const feeSummary = summarizeFeeSample(feeSampleRes.results);
	console.log(`[fees] sampled=${feeSummary.sampled}, withFd=${feeSummary.withFd}, withoutFd=${feeSummary.withoutFd}, errors=${feeSummary.errors}, byFd=${JSON.stringify(feeSummary.byFd)}`);

	// 4. Stage A: prices-history
	const stageAStats = { total: workMarkets.length, cacheHits: 0, fetched: 0, ok: 0, errors: 0, hit15: 0, hit12: 0, hit09: 0, hit05: 0, hit02: 0, fallbackWindow: 0, windowClamped: 0, res60: 0, res300: 0, resOther: 0 };
	let smiejPricesPayload = null;
	let doneA = 0;

	await runPool(workMarkets, opts.concurrency, async (m) => {
		try {
			const { cached, payload } = await fetchPricesHistory(http, opts, m);
			if (cached) stageAStats.cacheHits++;
			else stageAStats.fetched++;
			if (m.conditionId === SMIEJ_CID) smiejPricesPayload = payload;
			const sa = analyzeStageA(m, payload);
			m.stageA = sa;
			stageAStats.ok++;
			if (sa.fallbackWindow) stageAStats.fallbackWindow++;
			if (sa.windowClamped) stageAStats.windowClamped++;
			if (sa.resSec === 60) stageAStats.res60++;
			else if (sa.resSec === 300) stageAStats.res300++;
			else if (sa.resSec !== null) stageAStats.resOther++;
			const minAny = Math.min(sa.minP0 ?? 1, sa.minP1 ?? 1);
			if (minAny <= 0.15) stageAStats.hit15++;
			if (minAny <= 0.12) stageAStats.hit12++;
			if (minAny <= 0.09) stageAStats.hit09++;
			if (minAny <= 0.05) stageAStats.hit05++;
			if (minAny <= 0.02) stageAStats.hit02++;
		} catch (err) {
			stageAStats.errors++;
			m.stageA = { ok: false, error: err?.message || String(err), hit12: false, hits0: {}, hits1: {} };
		}
		doneA++;
		if (doneA % 250 === 0 || doneA === workMarkets.length) {
			const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);
			console.log(`[stageA] ${doneA}/${workMarkets.length} (${elapsed}s) ok=${stageAStats.ok} err=${stageAStats.errors} hit12=${stageAStats.hit12} cache=${stageAStats.cacheHits} fetch=${stageAStats.fetched}`);
		}
	});

	// 5. Stage B: trades for every market touching <= 0.12 in Stage A (plus Smiej).
	// Optional --stage-b-min-pregame / --stage-b-min-rem skip hopeless late-game or deep-underdog
	// markets before hitting /v2/trades (~70-80% fewer Data API requests on future runs).
	const stageBTargets = workMarkets.filter((m) => {
		if (m.conditionId === SMIEJ_CID) return true;
		if (!m.stageA?.hit12) return false;
		if (opts.stageBMinPregame <= 0 && opts.stageBMinRem <= 0) return true;
		const p0Pre = m.stageA.pregameP0;
		const sides = [
			{ hit: m.stageA.hits0?.["0.12"], pre: typeof p0Pre === "number" ? p0Pre : null },
			{ hit: m.stageA.hits1?.["0.12"], pre: typeof p0Pre === "number" ? 1 - p0Pre : null },
		];
		return sides.some(({ hit, pre }) => {
			if (!hit) return false;
			if (opts.stageBMinPregame > 0 && (pre === null || pre < opts.stageBMinPregame)) return false;
			if (opts.stageBMinRem > 0 && (typeof hit.remFrac !== "number" || hit.remFrac < opts.stageBMinRem)) return false;
			return true;
		});
	});
	const stageBStats = { eligible: stageBTargets.length, skipped: opts.skipStageB, cacheHits: 0, fetched: 0, ok: 0, errors: 0, truncated: 0, totalTrades: 0, emptyTrades: 0 };
	let smiejTradesPayload = null;

	if (!opts.skipStageB) {
		console.log(`[stageB] Fetching trades for ${stageBTargets.length} Stage A <= 0.12 markets (maxTradePages=${opts.maxTradePages})...`);
		let doneB = 0;
		await runPool(stageBTargets, opts.concurrency, async (m) => {
			try {
				const maxPages = m.conditionId === SMIEJ_CID ? 10 : opts.maxTradePages;
				const { cached, payload } = await fetchTrades(http, opts, m, { maxPages });
				if (cached) stageBStats.cacheHits++;
				else stageBStats.fetched++;
				if (m.conditionId === SMIEJ_CID) smiejTradesPayload = payload;
				const sb = analyzeStageB(m, payload);
				m.stageB = sb;
				stageBStats.ok++;
				if (sb.tradesTruncated) stageBStats.truncated++;
				if (!sb.hasTrades) stageBStats.emptyTrades++;
				stageBStats.totalTrades += sb.tradeCount;
			} catch (err) {
				stageBStats.errors++;
				m.stageB = { ok: false, error: err?.message || String(err) };
			}
			doneB++;
			if (doneB % 200 === 0 || doneB === stageBTargets.length) {
				const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);
				console.log(`[stageB] ${doneB}/${stageBTargets.length} (${elapsed}s) ok=${stageBStats.ok} err=${stageBStats.errors} trunc=${stageBStats.truncated} cache=${stageBStats.cacheHits} fetch=${stageBStats.fetched}`);
			}
		});
	}

	for (const m of workMarkets) {
		if (m.stageB === undefined) m.stageB = null;
	}

	// 6. Save Smiej full case study when included
	const smiejCaseStudyPath = path.join(opts.cacheDir, "smiej-case-study.json");
	let smiejVerification = null;
	if (smiej) {
		smiejVerification = verifySmiejOrientation(smiejTradesPayload?.data || [], smiej.market);
		const smiejRecord = workMarkets.find((m) => m.conditionId === SMIEJ_CID) || null;
		writeJsonAtomic(smiejCaseStudyPath, {
			generatedAt: new Date().toISOString(),
			market: smiej.market,
			rawGamma: smiej.raw,
			clobMarket: feeSampleRes.smiejClobRaw,
			verification: smiejVerification,
			stageA: smiejRecord?.stageA ?? null,
			stageB: smiejRecord?.stageB ?? null,
			pricesHistory: smiejPricesPayload?.data ?? [],
			trades: (smiejTradesPayload?.data ?? []).map((tr) => {
				const p0 = tr.oi === 0 ? tr.p : 1 - tr.p;
				return { ...tr, p0: r6(p0), p1: r6(1 - p0) };
			}),
		});
	}

	// 7. Compute dataset diagnostics
	const closedOnly = workMarkets.filter((m) => !m.isCaseStudy && m.closed);
	const sportCounts = {};
	const leagueCounts = {};
	const typeCounts = {};
	const dayCounts = {};
	let earliestClosedSec = Infinity;
	let latestClosedSec = -Infinity;
	let earliestGameStartSec = Infinity;
	let latestGameStartSec = -Infinity;
	let hasGameStartCount = 0;
	let delayedCloseCount = 0;
	let negRiskCount = 0;
	let yesNoCount = 0;
	for (const m of closedOnly) {
		incCount(sportCounts, m.sport);
		incCount(leagueCounts, m.league);
		incCount(typeCounts, m.sportsMarketType);
		incCount(dayCounts, m.day);
		if (m.closedSec !== null) {
			earliestClosedSec = Math.min(earliestClosedSec, m.closedSec);
			latestClosedSec = Math.max(latestClosedSec, m.closedSec);
		}
		if (m.gameStartSec !== null) {
			hasGameStartCount++;
			earliestGameStartSec = Math.min(earliestGameStartSec, m.gameStartSec);
			latestGameStartSec = Math.max(latestGameStartSec, m.gameStartSec);
		}
		if (m.hasDelayedClose) delayedCloseCount++;
		if (m.negRisk) negRiskCount++;
		if (m.isYesNo) yesNoCount++;
	}
	const dateSpanDays =
		Number.isFinite(earliestClosedSec) && Number.isFinite(latestClosedSec)
			? r2((latestClosedSec - earliestClosedSec) / 86400)
			: null;

	const dataset = {
		meta: {
			schemaVersion: 1,
			generatedAt: new Date().toISOString(),
			elapsedSec: r2((Date.now() - tStart) / 1000),
			params: opts,
			takerFeeAssumption: { rate: TAKER_FEE_RATE, exponent: TAKER_FEE_EXP, formula: "shares * r * (p * (1 - p))^e" },
			orientationFormula: "p_out0 = (outcome_index === 0) ? price : (1 - price)",
			notionalConvention: "underdog USD outlay = shares * p_side (NOT shares * (1 - p_side))",
			discovery: {
				...discovery.counts,
				universeCleanCount: discovery.clean.length,
				voidExamples: discovery.voidExamples,
				sportCoverageBeforeSampling: sortCountsDesc(sportCoverageBefore),
			},
			datasetSummary: {
				totalMarketsInFile: workMarkets.length,
				closedResolvedCount: closedOnly.length,
				caseStudyIncluded: Boolean(smiej),
				caseStudySlug: smiej ? SMIEJ_SLUG : null,
				hasGameStartCount,
				delayedCloseGt12hCount: delayedCloseCount,
				negRiskCount,
				yesNoCount,
				earliestClosedTime: Number.isFinite(earliestClosedSec) ? new Date(earliestClosedSec * 1000).toISOString() : null,
				latestClosedTime: Number.isFinite(latestClosedSec) ? new Date(latestClosedSec * 1000).toISOString() : null,
				earliestGameStart: Number.isFinite(earliestGameStartSec) ? new Date(earliestGameStartSec * 1000).toISOString() : null,
				latestGameStart: Number.isFinite(latestGameStartSec) ? new Date(latestGameStartSec * 1000).toISOString() : null,
				dateSpanDays,
				distinctDays: Object.keys(dayCounts).length,
				sportCounts: sortCountsDesc(sportCounts),
				topLeagues: Object.fromEntries(Object.entries(sortCountsDesc(leagueCounts)).slice(0, 30)),
				typeCounts: sortCountsDesc(typeCounts),
				dayCounts: Object.fromEntries(Object.entries(dayCounts).sort((a, b) => a[0].localeCompare(b[0]))),
			},
			feeScheduleSample: feeSummary,
			smiejVerification,
			stageAStats,
			stageBStats,
			apiStats: http.stats,
		},
		markets: workMarkets,
	};

	writeJsonAtomic(opts.out, dataset);
	const outSize = fs.statSync(opts.out).size;
	const smiejSize = smiej && fs.existsSync(smiejCaseStudyPath) ? fs.statSync(smiejCaseStudyPath).size : null;
	console.log(`[done] elapsed=${dataset.meta.elapsedSec}s`);
	console.log(`[out] ${opts.out} (${(outSize / 1e6).toFixed(2)} MB)`);
	if (smiejSize !== null) {
		console.log(`[out] ${smiejCaseStudyPath} (${(smiejSize / 1e3).toFixed(1)} KB)`);
	}
	console.log(`[summary] ${JSON.stringify({ datasetSummary: dataset.meta.datasetSummary, stageAStats, stageBStats, feeByFd: feeSummary.byFd, smiejVerification, apiStats: http.stats }, null, 2)}`);
}

main().catch((err) => {
	console.error("[fatal]", err);
	process.exit(1);
});
