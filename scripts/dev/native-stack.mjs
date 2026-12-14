import { execFileSync, spawn } from "node:child_process";
import { chmodSync, createWriteStream, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { prepareSharedWorker } from "./shared-worker-runtime.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim();
const primary = dirname(common);
for (const name of [".env.local", ".env.cogni"]) {
  if (!existsSync(join(root, name)) && existsSync(join(primary, name))) { copyFileSync(join(primary, name), join(root, name)); chmodSync(join(root, name), 0o600); }
}
if (!existsSync(join(root, ".env.local"))) throw new Error("Configure the primary clone's .env.local once; follow poly-local-bootstrap");
const values = parseEnv(readFileSync(join(root, ".env.local"), "utf8"));
const env = { ...process.env, ...values, TZ: "UTC", npm_config_workspace_concurrency: "1" };
if (env.DEPLOY_ENVIRONMENT !== "local" || env.APP_ENV !== "production") throw new Error("Native stack requires DEPLOY_ENVIRONMENT=local and APP_ENV=production");
function local(name, fallback) {
  const raw = env[name] ?? fallback;
  const u = new URL(name === "TEMPORAL_ADDRESS" ? `http://${raw}` : raw);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) throw new Error(`${name} must use loopback`);
  return u;
}
const app = local("APP_BASE_URL");
const graph = local("LANGGRAPH_DEV_URL");
const db = local("DATABASE_SERVICE_URL");
const redis = local("REDIS_URL");
const gateway = local("LITELLM_BASE_URL");
const worker = local("SCHEDULER_WORKER_HEALTH_URL");
const temporal = local("TEMPORAL_ADDRESS");
const data = env.LOCAL_DATA_DIR;
if (!data || !existsSync(join(data, "pg/PG_VERSION"))) throw new Error("LOCAL_DATA_DIR must name the existing persistent native Poly data directory; bootstrap it once, never replace an existing database");
if (!env.OPENROUTER_API_KEY || !env.LOCAL_SHARED_WORKER_SOURCE) throw new Error("Set your developer OPENROUTER_API_KEY and LOCAL_SHARED_WORKER_SOURCE in the primary .env.local");
const logDir = join(root, ".context/dev-logs");
const runtimeDir = join(root, ".context/tmp/native-runtime");
mkdirSync(logDir, { recursive: true, mode: 0o700 });
mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
const lock = join(primary, ".context/tmp/poly-native-stack.lock");
mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
const token = randomUUID();
const owned = [];
let pgStarted = false;
let pgPid;
let appChild;
let stopping;
let locked = false;
const pgCtl = env.LOCAL_PG_CTL ?? "pg_ctl";

async function listening(url) {
  const { createConnection } = await import("node:net");
  return new Promise((accept) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); accept(true); });
    socket.once("error", () => accept(false));
    socket.once("timeout", () => { socket.destroy(); accept(false); });
  });
}
async function waitHttp(name, url, headers = {}) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (stopping) throw new Error("Stack stopped during startup");
    try { if ((await fetch(url, { headers, signal: AbortSignal.timeout(3000) })).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${name} did not become ready within120seconds; inspect .context/dev-logs`);
}
async function waitPort(name, url) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (stopping) throw new Error("Stack stopped during startup");
    if (await listening(url)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${name} did not start within30seconds`);
}
function run(name, command, args, childEnv) {
  const log = createWriteStream(join(logDir, `${name}.log`), { flags: "a", mode: 0o600 });
  const child = spawn(command, args, { cwd: root, env: childEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  child.once("close", () => log.end());
  child.once("error", (error) => { console.error(`${name}: ${error.message}`); void stop(1); });
  child.once("exit", () => { if (!stopping) { console.error(`${name} exited; stopping owned stack`); void stop(1); } });
  owned.push(child);
  return child;
}
async function stop(code) {
  if (stopping) return stopping;
  stopping = (async () => {
    if (appChild?.pid) { try { process.kill(-appChild.pid, "SIGTERM"); } catch {} }
    if (appChild && appChild.exitCode === null) {
      await Promise.race([
        new Promise((r) => appChild.once("close", r)),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
    }
    if (appChild?.pid) { try { process.kill(-appChild.pid, "SIGKILL"); } catch {} }
    for (const child of [...owned].reverse()) {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && owned.some((child) => child.exitCode === null && child.signalCode === null)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const child of owned) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
    if (pgStarted && existsSync(join(data, "pg/postmaster.pid")) && readFileSync(join(data, "pg/postmaster.pid"), "utf8").split("\n")[0] === pgPid) {
      execFileSync(pgCtl, ["-D", join(data, "pg"), "-m", "fast", "-w", "stop"], { stdio: "inherit" });
    }
    if (locked && existsSync(join(lock, "owner.json")) && JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).token === token) rmSync(lock, { recursive: true });
    process.exitCode = code;
  })();
  return stopping;
}
process.once("SIGINT", () => void stop(130));
process.once("SIGTERM", () => void stop(143));

try {
  if (existsSync(lock)) {
    const owner = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"));
    let alive = true;
    try { process.kill(owner.pid, 0); } catch (e) { if (e.code === "ESRCH") alive = false; }
    if (alive) throw new Error(`Local stack already belongs to ${owner.workspace} (PID${owner.pid})`);
    rmSync(lock, { recursive: true });
  }
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, workspace: root, token }), { mode: 0o600 });
  locked = true;
  for (const [name, url] of Object.entries({ app, graph, redis, temporal, gateway, worker })) {
    if (await listening(url)) throw new Error(`${name} port is occupied; preserve its owner and coordinate a handoff. This command never reuses unknown services.`);
  }
  if (!existsSync(join(root, "node_modules/yaml")) || !existsSync(join(root, "app/node_modules/next"))) {
    try { execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile"], { cwd: root, env, stdio: "inherit" }); }
    catch { execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: root, env, stdio: "inherit" }); }
  }
  const { parse } = await import("yaml");
  const identity = parse(readFileSync(join(root, ".cogni/repo-spec.yaml"), "utf8"));
  if (!await listening(db)) {
    execFileSync(pgCtl, ["-D", join(data, "pg"), "-l", join(logDir, "postgres.log"), "-w", "start"], { stdio: "inherit" });
    pgStarted = true;
    pgPid = readFileSync(join(data, "pg/postmaster.pid"), "utf8").split("\n")[0];
  } else {
    execFileSync(pgCtl, ["-D", join(data, "pg"), "status"], { stdio: "ignore" });
    const running = readFileSync(join(data, "pg/postmaster.pid"), "utf8").split("\n");
    if (Number(running[3]) !== Number(db.port)) throw new Error("Postgres listener does not match LOCAL_DATA_DIR");
    const pids = execFileSync("lsof", ["-t", "-nP", `-iTCP:${db.port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).trim().split("\n");
    if (!pids.includes(running[0])) throw new Error("Postgres listener belongs to another data directory");
  }
  run("redis", "redis-server", ["--bind", "127.0.0.1", "--port", redis.port, "--maxmemory", "64mb", "--maxmemory-policy", "noeviction", "--dir", data, "--dbfilename", "dump.rdb"], { PATH: env.PATH, HOME: env.HOME });
  run("temporal", "temporal", ["server", "start-dev", "--ip", "127.0.0.1", "--port", temporal.port, "--headless", "--namespace", env.TEMPORAL_NAMESPACE, "--db-filename", join(data, "temporal.db")], { PATH: env.PATH, HOME: env.HOME, GOMAXPROCS: "2", GOMEMLIMIT: "192MiB" });
  run("gateway", "uvx", ["--python", "3.12", "--from", `litellm[proxy]==${env.LOCAL_LITELLM_VERSION ?? "1.113.4"}`, "litellm", "--config", join(root, "config/local-litellm.yaml"), "--host", "127.0.0.1", "--port", gateway.port, "--num_workers", "1"], { PATH: env.PATH, HOME: env.HOME, TZ: "UTC", OPENROUTER_API_KEY: env.OPENROUTER_API_KEY, LITELLM_MASTER_KEY: env.LITELLM_MASTER_KEY, LITELLM_LOG: "ERROR" });
  await waitHttp("gateway", new URL("/model/info", gateway), { Authorization: `Bearer ${env.LITELLM_MASTER_KEY}` });
  await waitPort("Temporal", temporal);
  await waitPort("Redis", redis);
  {
    const prepared = await prepareSharedWorker(env.LOCAL_SHARED_WORKER_SOURCE, join(runtimeDir, "worker"), root);
    run("scheduler-worker", process.execPath, ["--import", "tsx", prepared.entry], {
      PATH: env.PATH, HOME: env.HOME, TZ: "UTC", NODE_ENV: "development", LOG_LEVEL: "info", SERVICE_NAME: "poly-local-scheduler", HEALTH_PORT: worker.port,
      TEMPORAL_ADDRESS: env.TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE: env.TEMPORAL_NAMESPACE, TEMPORAL_TASK_QUEUE: env.TEMPORAL_TASK_QUEUE,
      SCHEDULER_API_TOKEN: env.SCHEDULER_API_TOKEN, COGNI_NODE_ENDPOINTS: `${identity.node_id}=${app.origin}`, TSX_TSCONFIG_PATH: prepared.tsconfig,
    });
  }
  await waitHttp("scheduler worker", new URL("/readyz", worker));
  appChild = spawn(process.execPath, [join(root, "scripts/dev/local-stack.mjs")], { cwd: root, env, stdio: "inherit", detached: true });
  appChild.once("error", (e) => { console.error(e.message); void stop(1); });
  appChild.once("exit", (code) => { if (!stopping) void stop(code ?? 1); });
  await waitHttp("app", new URL("/livez", app));
  await waitHttp("graph", new URL("/ok", graph));
  console.log(`Poly native services listening at ${app.origin}; verify authenticated account and native trading before claiming readiness. Ctrl-C stops only services this command started.`);
  await new Promise((accept) => appChild.once("close", accept));
} catch (error) {
  console.error(error.message);
  await stop(1);
}
