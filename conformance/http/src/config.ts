import path from "node:path";

export const APP_NAMES = ["rust", "go", "ts"] as const;
export type AppName = (typeof APP_NAMES)[number];

/** Ports reserved for the harness. */
export const PORTS: Record<AppName, number> = { rust: 18101, go: 18102, ts: 18103 };

export const POSTGRES = {
  container: "laravel-ts-diff-pg",
  hostPort: 15432,
  image: "postgres:17-alpine",
  databases: { rust: "diff_rust", go: "diff_go" },
} as const;

/**
 * A throwaway key shared by all three apps. The apps only ever listen on loopback and keep no data between runs,
 * so a fixed key keeps cookies, CSRF tokens and signed URLs reproducible without being a secret.
 */
export const APP_KEY = `base64:${Buffer.from("laravel-ts-conformance-key-00001").toString("base64")}`;

export const APP_NAME = "Laravel";

export const HTTP_DIR = path.resolve(import.meta.dir, "..");
export const FRAMEWORK_ROOT = path.resolve(HTTP_DIR, "../..");
export const SCRIPTS_DIR = path.join(HTTP_DIR, "scripts");
export const TRACES_DIR = path.join(HTTP_DIR, "traces");
export const ALLOWLIST_FILE = path.join(HTTP_DIR, "expected-differences.json");
export const OUT_DIR = path.join(HTTP_DIR, ".out");

export const HOME = process.env.HOME ?? "";
export const DEFAULT_UPSTREAM_DIR = path.join(HOME, ".cache", "laravel-ts-upstream");

export const UPSTREAM_REPOS = ["rust-framework", "go-framework", "rust", "go"] as const;
export type UpstreamRepo = (typeof UPSTREAM_REPOS)[number];
