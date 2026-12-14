# cc-account-proxy

Single-process proxy that multiplexes **≥2 Claude Code OAuth accounts** behind one
`ANTHROPIC_BASE_URL`. Switching accounts is just swapping which token goes on the
`Authorization` header — the real work is **token-refresh management** (single-flight,
rotated-refresh-token persistence, dead-account handling), which lives in
`src/tokenManager.ts`.

## Architecture

```
Claude Code ──▶ proxy :3000 ──▶ api.anthropic.com
                  │
                  ├─ Selector       session → account   (reset-aware | fillfirst | roundrobin)
                  ├─ TokenManager   valid token, refresh, single-flight, rotation
                  └─ CredentialStore per-account JSON files (atomic write, chmod 600)
```

- **Selector** (`src/selector.ts`)  -  the default `reset-aware` mode pins a session to a healthy
  account while its headroom remains above the repin threshold. When choosing again, it uses
  the highest-priority eligible accounts and prefers the account with the most rate-limit
  headroom. Set `SELECTOR=fillfirst` to drain the eligible account with the least headroom first,
  or `SELECTOR=roundrobin` to rotate among eligible accounts of the highest priority.
- **TokenManager**  -  refreshes 5 minutes before expiry by default; N concurrent requests trigger ONE refresh
  (single-flight) so a rotated refresh token can't be raced into revocation; persists the new
  refresh token atomically the instant it lands; marks an account `dead` on a rejected refresh
  instead of hammering it.
- **Failover** — a `429` cools the account down (parses the reset header) and the request
  fails over to the next healthy account; a surprise `401` forces one refresh and retries.

## Setup

```bash
npm install
npm run enroll                      # enroll current login from macOS keychain
npm run enroll -- --file alt.json --label work   # add a 2nd account from a copied blob
npm run accounts -- list
npm start
```

Then point Claude Code at it:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:3000/s/claude-work
```

Health/inspection: `curl http://127.0.0.1:3000/healthz`.

### Keep sessions separate

The `/s/<session-id>` prefix gives the selector a stable session key. Use the same ID for
requests that should stay pinned to the same account, and a different ID for an independent
Claude Code or CMUX session. The proxy prints a per-session base URL at startup. The ID is a
routing label, not an authentication secret.

### Manage enrolled accounts

```bash
npm run accounts -- list
npm run accounts -- revive work
npm run accounts -- remove work
```

`revive` clears the local dead-account flag; use it only after confirming the account can
refresh successfully. If its credential is rejected, enroll valid credentials again rather
than repeatedly reviving it.

### Local operation and credentials

The proxy listens on `127.0.0.1` by default. Keep it local; it has no remote-user boundary.
`AUTHS_DIR` defaults to `auths/` and contains one credential file per account. Protect those
credentials and any backups like private keys; see Verify before trusting for token-file details.
`PROXY_HOST`, `PROXY_PORT`, `AUTHS_DIR`, and `SELECTOR` are the main settings for the listener,
credential location, and account choice.

## ⚠️ Verify before trusting

These OAuth constants are best-effort defaults (`src/config.ts`); confirm against your own
captured Claude Code login/refresh traffic — if wrong you get 401s even when everything else
is correct:

- `tokenEndpoint`, `clientId`, `oauthBeta` (`anthropic-beta: oauth-2025-04-20`)

The `auths/` directory holds live access and refresh tokens in plaintext. Its per-account files
are gitignored and written `0600`. Treat the directory and its backups like SSH keys.
