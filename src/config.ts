/**
 * Central config. Values marked [VERIFY] are best-effort defaults for the
 * Claude Code OAuth flow — confirm them against your own captured login
 * traffic before trusting the proxy in anger. If any are wrong you get 401s
 * even when every other part is correct.
 */
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;

export const config = {
  /** Where the proxy listens. Point Claude Code at this via ANTHROPIC_BASE_URL. */
  port: Number(env.PROXY_PORT ?? 3000),
  host: env.PROXY_HOST ?? "127.0.0.1",

  /** Upstream Anthropic API base. */
  upstreamBase: env.UPSTREAM_BASE ?? "https://api.anthropic.com",

  /** OAuth token endpoint used for refresh. [VERIFY] */
  tokenEndpoint:
    env.OAUTH_TOKEN_ENDPOINT ?? "https://console.anthropic.com/v1/oauth/token",

  /** Public Claude Code OAuth client id. [VERIFY] */
  clientId:
    env.OAUTH_CLIENT_ID ?? "9d1c250a-e61b-44d9-88ed-5944d1962f5e",

  /** Refresh this many ms BEFORE expiresAt to avoid mid-flight expiry. */
  refreshSkewMs: Number(env.REFRESH_SKEW_MS ?? 60_000),

  /** anthropic-beta value required for OAuth (subscription) requests. [VERIFY] */
  oauthBeta: env.OAUTH_BETA ?? "oauth-2025-04-20",

  /** Credential store on disk (gitignored, chmod 600). */
  accountsFile: env.ACCOUNTS_FILE ?? join(homedir(), "cc-account-proxy", "accounts.json"),

  /** Selection strategy: "round-robin" | "sticky". sticky wraps round-robin. */
  selector: (env.SELECTOR ?? "sticky") as "round-robin" | "sticky",

  /** Default cooldown when a 429 gives no parseable reset (ms). */
  defaultCooldownMs: Number(env.DEFAULT_COOLDOWN_MS ?? 5 * 60_000),
} as const;
