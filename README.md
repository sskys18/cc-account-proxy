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
                  ├─ Selector       session → account   (pluggable: round-robin | sticky)
                  ├─ TokenManager   valid token, refresh, single-flight, rotation
                  └─ CredentialStore accounts.json (atomic write, chmod 600)
```

- **Selector** (`src/selector.ts`) — the policy is expected to keep changing, so it's an
  interface. `round-robin` rotates across healthy accounts; `sticky` pins a session to one
  account (prompt cache is per-account, so bouncing wastes cache hits) and only re-picks on
  rate-limit/death, delegating the fresh pick to the base strategy.
- **TokenManager** — refreshes ~60s before expiry; N concurrent requests trigger ONE refresh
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
export ANTHROPIC_BASE_URL=http://127.0.0.1:3000
```

Health/inspection: `curl localhost:3000/healthz`.

## ⚠️ Verify before trusting

These OAuth constants are best-effort defaults (`src/config.ts`); confirm against your own
captured Claude Code login/refresh traffic — if wrong you get 401s even when everything else
is correct:

- `tokenEndpoint`, `clientId`, `oauthBeta` (`anthropic-beta: oauth-2025-04-20`)

`accounts.json` holds live refresh tokens in plaintext — it is gitignored and written `0600`.
Treat it like an SSH key.
