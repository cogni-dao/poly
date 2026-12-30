import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  transpilePackages: ["@cogni/node-app", "@cogni/node-ui-kit"],
  // Tell Next.js where the workspace root is so standalone output
  // includes shared packages and resolves node_modules correctly.
  outputFileTracingRoot: path.join(__dirname, "../"),
  // Prevent Turbopack from bundling (and per-route duplicating) heavy server-only
  // packages. These resolve as Node.js requires at runtime instead. (spike.0203)
  serverExternalPackages: [
    // Local startup already builds this server-only runtime. Keep its LangChain
    // dependency graph and the OTel SDK out of every cold development bundle.
    ...(process.env.NODE_ENV === "development"
      ? [
          "@cogni/langgraph-graphs",
          "@cogni/poly-graphs",
          "@polymarket/client",
          "@opentelemetry/sdk-node",
        ]
      : []),
    // Native addons / build-tool incompatible
    "dockerode",
    "ssh2",
    "cpu-features",
    "tigerbeetle-node",
    "@cogni/financial-ledger",
    // Codex: subprocess spawns native binary — standalone tracing prunes platform optional deps
    "@openai/codex-sdk",
    "@openai/codex",
    "@openai/codex-linux-x64",
    // Heavy server-only deps — prevent per-route duplication in dev
    "@temporalio/client",
    "@grpc/grpc-js",
    "ioredis",
    "drizzle-orm",
    "postgres",
    "viem",
    "langfuse",
    "pino",
    "pino-pretty",
    "prom-client",
    "@cogni/geo-perimeter",
    "geoip-country",
    "posthog-node",
    // ONE_MODULE_INSTANCE (bug.5677): the container is a process singleton shared by every bundle graph (bug.5066),
    // so a route must see the same knowledge-store module the container was built with. Bundled per graph, the route's
    // `instanceof ContributionConflictError` etc. never matched the container's errors, and every typed refusal or
    // conflict became a 500. Both names point at the same release tarball.
    "@cogni/knowledge-store",
    "@cogni-dao/knowledge-store",
  ],
  // WalletConnect pulls pino@7 → thread-stream@0.15 which ships test files
  // requiring 'tape'. outputFileTracingRoot broadens tracing to monorepo root,
  // exposing these. Exclude test/bench dirs from tracing.
  outputFileTracingExcludes: {
    "/**": [
      "**/thread-stream/test/**",
      "**/pino/test/**",
      "**/pino/benchmarks/**",
    ],
  },
  // task.0370 (mirrored from operator/next.config.ts): force-include the
  // migrator subpath so the runtime image's `migrate` initContainer can
  // `import "drizzle-orm/postgres-js/migrator"`. Next.js's nft would
  // otherwise prune it because the app itself only imports the driver
  // (drizzle-orm core), not the migrator subpath.
  outputFileTracingIncludes: {
    "/**": [
      "**/node_modules/drizzle-orm/**/*",
      "**/node_modules/postgres/**/*",
      // task.1791071427: geo-perimeter 0.2.0 loads its optional geoip-country peer via createRequire; trace the whole package.
      "**/node_modules/geoip-country/**/*",
    ],
  },
  // Temporary containment (bug.0157): WalletConnect pulls pino@7 → thread-stream
  // which ships test files requiring 'tape'/'tap'. Stub thread-stream for Turbopack
  // so it doesn't follow the test-file dependency chain during Client Component SSR.
  turbopack: {
    resolveAlias: {
      "thread-stream": "./src/shared/stubs/thread-stream-noop.ts",
    },
  },
  typescript: {
    tsconfigPath: "./tsconfig.app.json",
  },
  // A detail page lives at its API path without /api/v1 (frontend-development §1.11).
  // Published links still use the old inbox path: keep this 308 (story.0115).
  async redirects() {
    return [
      {
        source: "/knowledge/inbox/:contributionId",
        destination: "/knowledge/contributions/:contributionId",
        permanent: true,
      },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "sonarcloud.io",
        pathname: "/api/project_badges/measure",
      },
    ],
  },
  experimental: {
    // Enable server-side source maps only in production so `next dev` stops
    // holding full monorepo SSR sourcemaps in Turbopack RAM.
    // Does NOT expose maps to the browser (productionBrowserSourceMaps defaults to false).
    serverSourceMaps: process.env.NODE_ENV === "production",
  },
};

export default nextConfig;
