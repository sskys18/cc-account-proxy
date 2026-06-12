import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
const root = env.PROXY_ROOT ?? join(homedir(), "cc-account-proxy");

export const config = {
  port: Number(env.PROXY_PORT ?? 3000),
  host: env.PROXY_HOST ?? "127.0.0.1",
  upstreamBase: env.UPSTREAM_BASE ?? "https://api.anthropic.com",

  /** VERIFIED 2026-06-12: api.anthropic.com (NOT console.* → CF 1010). */
  tokenEndpoint:
    env.OAUTH_TOKEN_ENDPOINT ?? "https://api.anthropic.com/v1/oauth/token",
  clientId: env.OAUTH_CLIENT_ID ?? "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  oauthBeta: env.OAUTH_BETA ?? "oauth-2025-04-20",

  /** Per-account credential files live here. */
  authsDir: env.AUTHS_DIR ?? join(root, "auths"),
  /** Shared SSOT for statusline + cmux-resume. */
  stateFile: env.STATE_FILE ?? join(root, "state.json"),

  /** Refresh this many ms before expiry (background loop + lazy guard). */
  refreshLeadMs: Number(env.REFRESH_LEAD_MS ?? 5 * 60_000),
  /** Background refresh loop tick. */
  refreshTickMs: Number(env.REFRESH_TICK_MS ?? 60_000),

  /** "reset-aware" | "fillfirst" | "roundrobin". */
  selector: (env.SELECTOR ?? "reset-aware") as
    | "reset-aware"
    | "fillfirst"
    | "roundrobin",
  /** A window counts as "about to reset" within this (ms) → headroom treated as full. */
  replanLeadMs: Number(env.REPLAN_LEAD_MS ?? 60_000),
  /** Eligibility ceiling: utilization at/above this = not eligible. */
  utilCeiling: Number(env.UTIL_CEILING ?? 0.98),
  /** Re-pin a sticky session away once its binding headroom drops below this. */
  repinHeadroom: Number(env.REPIN_HEADROOM ?? 0.1),
  /** Default cooldown when a 429 carries no parseable reset (ms). */
  defaultCooldownMs: Number(env.DEFAULT_COOLDOWN_MS ?? 5 * 60_000),

  /** Opus planner. Disabled if PLANNER_ENABLED=0. */
  plannerEnabled: (env.PLANNER_ENABLED ?? "1") !== "0",
  plannerModel: env.PLANNER_MODEL ?? "claude-opus-4-8",
  /** Console API key for the planner call. If unset, planner uses a currently
   *  valid account access token (never forces a refresh). */
  plannerApiKey: env.PLANNER_API_KEY ?? "",
  /** Floor between planner runs (ms) — guards exhaustion-poke spam. */
  plannerMinIntervalMs: Number(env.PLANNER_MIN_INTERVAL_MS ?? 10 * 60_000),
  /** Fallback cadence when no reset boundary is known yet (ms). */
  plannerIdleIntervalMs: Number(env.PLANNER_IDLE_INTERVAL_MS ?? 30 * 60_000),
} as const;
