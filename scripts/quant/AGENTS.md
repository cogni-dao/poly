# AGENTS.md — `scripts/quant/`

`scripts/quant/` holds **only** hosted replay/sandbox runners, operational CLIs, and the shared `lib/` toolkit. It is **not** a dumping ground for finished one-off spike scripts.

## Rules (CI-enforced by `app/tests/meta/quant-folder-hygiene.test.ts`)

1. **Zero new top-level files:** adding any new file directly under `scripts/quant/` fails CI.
2. **One subdirectory only:** `scripts/quant/lib/` (`<= 1,200 LOC`/file, relative `./` or `../../../app/src/features/` imports only, zero `@/` aliases, zero one-off probe filenames).
3. **Inline probes by default (zero PRs, zero CI burn):**
   - Put reusable helpers in `scripts/quant/lib/{polymarket-data,stats,sim-fills,index}.ts`.
   - Write ephemeral research probes locally (e.g. `.context/tmp/probe.ts`, importing `./lib/index`), typically `150–400 LOC` (`< 20 KiB`).
   - Run remotely on EU `poly-sandbox` with:
     `pnpm exec tsx scripts/quant/sandbox-research-run.ts --file .context/tmp/probe.ts --wait`
   - Record reproducibility in a Dolt finding atom (`runId`, `scriptSha256`, `lib` commit SHA) — never merge single-use spike scripts to `main`.
4. **No local heavy compute:** never run `catalog-replay.ts`, bulk API crawls (`>30 s`), or multi-market backtests locally.
