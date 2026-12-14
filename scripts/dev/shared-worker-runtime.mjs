import { createRequire } from "node:module";
import { existsSync, lstatSync, readlinkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Prepare the existing shared worker for native use without editing its checkout. */
export async function prepareSharedWorker(sourceRoot, runtimeDir, polyRoot) {
  const entry = join(sourceRoot, "services/scheduler-worker/src/main.ts");
  const workflows = join(sourceRoot, "packages/temporal-workflows/src/scheduler.ts");
  if (!existsSync(entry) || !existsSync(workflows)) {
    throw new Error("LOCAL_SHARED_WORKER_SOURCE must contain the shared scheduler worker and workflows");
  }
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const modules = join(runtimeDir, "node_modules");
  const expectedModules = join(sourceRoot, "packages/temporal-workflows/node_modules");
  if (existsSync(modules) && (!lstatSync(modules).isSymbolicLink() || resolve(runtimeDir, readlinkSync(modules)) !== resolve(expectedModules))) {
    throw new Error("Worker runtime belongs to another source checkout; remove only its generated runtime directory and retry");
  }
  if (!existsSync(modules)) {
    symlinkSync(join(sourceRoot, "packages/temporal-workflows/node_modules"), join(runtimeDir, "node_modules"), "dir");
  }
  const paths = {};
  for (const dir of readdirSync(join(sourceRoot, "packages"), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const root = join(sourceRoot, "packages", dir.name);
    if (!existsSync(join(root, "package.json"))) continue;
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!pkg.name?.startsWith("@cogni/")) continue;
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      const target = typeof value === "string" ? value : value.import ?? value.default;
      if (typeof target !== "string") continue;
      const src = resolve(root, target.replace(/^\.\/dist\//, "./src/").replace(/\.js$/, ".ts"));
      if (existsSync(src)) paths[pkg.name + (key === "." ? "" : key.slice(1))] = [src];
    }
  }
  const localRequire = createRequire(join(polyRoot, "packages/node-shared/package.json"));
  const tsupRequire = createRequire(localRequire.resolve("tsup"));
  const { build } = await import(pathToFileURL(tsupRequire.resolve("esbuild")).href);
  const bundle = join(runtimeDir, "scheduler-workflows.cjs");
  await build({
    entryPoints: [workflows], outfile: bundle, bundle: true, format: "cjs",
    platform: "neutral", target: "es2022", external: ["@temporalio/workflow"],
    tsconfigRaw: { compilerOptions: { baseUrl: sourceRoot, paths } },
    logLevel: "warning",
  });
  const tsconfig = join(runtimeDir, "worker.tsconfig.json");
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: {
    baseUrl: sourceRoot,
    paths: {
      "@cogni/temporal-workflows/scheduler": [bundle],
      "@cogni/scheduler-core": [join(sourceRoot, "packages/scheduler-core/src/index.ts")],
    },
  } }), { mode: 0o600 });
  return { entry, tsconfig };
}
