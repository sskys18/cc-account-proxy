# Claude Account Router — Integrated Design

**Date:** 2026-06-12
**Status:** Design (awaiting user review → writing-plans)
**Scope:** Claude-only multi-account OAuth proxy + Opus capacity planner + cmux/statusline integration. Single owned Node codebase; CLIProxyAPI patterns borrowed, not its code.

---

## 1. Problem & thesis

Multiple cmux Claude Code sessions share a small pool of Claude subscription accounts. Today one account hits the **5h** (and **7d**) rolling cap and the session stalls until reset — which is the entire reason `cmux-resume` exists (it types `resume` into stalled sessions after the window resets).

**Thesis:** Put N accounts behind one proxy. On exhaustion, *fail over to another account mid-session* instead of waiting. The three existing gadgets collapse into one system around a single shared state:

| Component | Role in the unified system |
|-----------|----------------------------|
| **proxy** (new) | capacity multiplexer — routes each request to the best account, refreshes tokens, fails over on 429 |
| **statusline** (existing, claude-mine) | observability — shows *this* session's account + pool health |
| **cmux-resume** (existing) | reduced to a safety net — only when the **whole pool** is exhausted, arm for the earliest reset and resume |

Fast per-request routing is **deterministic** (proxy). Slow strategic re-planning happens only at **reset boundaries** via **Opus** (rare, non-blocking), with a deterministic fallback so the system never depends on the LLM being up.

## 2. Goals / non-goals

**Goals**
- One endpoint (`ANTHROPIC_BASE_URL`) multiplexing ≥2 Claude OAuth accounts.
- Token refresh that never blocks a request and never loses a rotated refresh token.
- Selection that continuously optimizes across **5h used%, 7d used%, 5h reset time, 7d reset time**.
- Per-session account affinity keyed by `CMUX_SURFACE_ID` (prompt-cache friendly).
- Transparent failover on 429; whole-pool-exhausted surfaces the earliest reset.
- statusline shows this session's account + pool; cmux-resume consumes the exhaustion signal.

**Non-goals**
- Non-Claude providers (Gemini/Codex/xAI). Claude only.
- Adopting/forking CLIProxyAPI. We borrow its *patterns* only.
- Policing subscription ToS — out of scope for this design.

## 3. Architecture

```
  cmux surface (zsh): export ANTHROPIC_BASE_URL=http://127.0.0.1:3000/s/$CMUX_SURFACE_ID
        │
        ▼
  ┌─────────────────────────── PROXY (Node, :3000) ───────────────────────────┐
  │  path /s/<surfaceId>/v1/...  → strip prefix, surfaceId = sticky session key │
  │                                                                            │
  │  Executor (per request, deterministic, no LLM):                            │
  │    1. selector.pick(surfaceId)  → account (sticky unless exhausted)         │
  │    2. tokenManager.getValid(acct) → token (background-refreshed)            │
  │    3. forward to api.anthropic.com with Bearer + oauth beta                 │
  │    4. scrape anthropic-ratelimit-unified-* from response → usage snapshot   │
  │    5. on 429 → cooldown(acct,model) + failover to next; all cooling → 429   │
  │       with earliest reset                                                  │
  └───────────────┬───────────────────────────────────┬────────────────────────┘
       writes     │                                   │  reads
                  ▼                                   ▼
        ┌──────── STATE (SSOT) ────────┐     ┌──── Opus PLANNER (sidecar) ────┐
        │ auths/<label>.json  (creds)  │◄────│ ~60s before any reset boundary │
        │ state.json:                  │write│ Opus reads pool usage+resets,  │
        │   accounts[].usage{5h,7d}    │prio │ emits plan → writes priority/  │
        │   sessions{surfaceId→acct}   │     │ mode into auths + state.plan   │
        │   plan{mode,priority,reason} │     │ fallback: deterministic V2     │
        │   pool{allCooling,earliest}  │     └────────────────────────────────┘
        └──────┬───────────────┬───────┘
        reads  │               │ reads
               ▼               ▼
       STATUSLINE          cmux-resume
   (CMUX_SURFACE_ID →     (pool.allCooling →
    my account + pool)     arm earliest reset + revive cooldowns)
```

## 4. Borrowed patterns (from CLIProxyAPI, reimplemented in Node)

1. **One file per account** — `auths/<label>.json` = `{access_token, refresh_token, expired, email, type:"claude", last_refresh, priority, scopes}`. A refresh rewrites only that file (atomic temp+rename). No whole-store rewrite race.
2. **Background auto-refresh loop** — a timer refreshes each account ~`RefreshLead` (e.g. 5 min) before `expired`, so requests never wait on a token exchange. Single-flight per account guards rotation races.
3. **Per-(account,model) cooldown** — a 429 on opus cools down opus for that account only, not sonnet. Cooldown deadline parsed from `retry-after`/reset header; exponential backoff base 1s → max 30m when no hint.
4. **FillFirst vs RoundRobin selectors** — FillFirst drains one account before the next, which *staggers* rolling-window caps (one account's 5h burns while others stay fresh). RoundRobin spreads. Both are strategies the planner/selector can choose.
5. **All-cooling → earliest-reset 429** — when every account is cooling, return 429 carrying the earliest reset time. This is exactly the cmux-resume trigger.
6. **Retry-across-credentials** — a single request may try up to N accounts before failing.
7. **Priority tiers** — `priority` attribute groups accounts; best available tier wins. This is the lever the Opus planner writes.

## 5. Selection logic

### 5.1 Deterministic core (always present; the fallback)
Per request for session `surfaceId`:
- **Sticky:** if `sessions[surfaceId]` is set and that account is healthy (not dead, not cooling, binding-headroom ≥ repin threshold) → reuse it (cache-friendly).
- **Fresh pick:** among eligible accounts (`used5h<98% AND used7d<98% AND not cooling AND not dead`), within the best `priority` tier, pick by **reset-aware effective headroom**:
  ```
  eff5h_remain = (reset5h - now < REPLAN_LEAD) ? 100 : (100 - used5h)
  score        = min(eff5h_remain, 100 - used7d)
  pick argmax(score); tie-break by deterministic id
  ```
  → an account whose 5h is about to reset is not abandoned; 7d (the true ceiling) is respected conservatively.
- **Mode:** `SELECTOR=fillfirst|reset-aware|roundrobin` (default `reset-aware`). FillFirst = pick the *lowest*-headroom-but-still-eligible account to drain-and-stagger.
- **Exhausted:** no eligible account → 429 with `pool.earliest` reset.

### 5.2 Opus planner (strategic, at reset boundaries)
- **Trigger:** ~`REPLAN_LEAD` (default 60s) before any account's 5h or 7d `reset_at`; also on unexpected whole-pool exhaustion (rate-limited, ≥ cooldown between calls). We know reset times in advance → **non-blocking**.
- **Input (JSON):** every account's `{label, used5h, reset5h, used7d, reset7d, dead, cooldownUntil, priority}`, the `sessions` map, recent per-account burn rate, active session count.
- **Output (structured JSON):** `{ mode, accounts:[{label, priority}], rationale }` — Opus reorders priority tiers and picks the selector mode for the window until the next boundary. Example reasoning it can do that hand-code can't: *"B's 7d is 96% and resets in 4 days → demote B to backup; A's 7d resets in 6h → promote A and FillFirst it."*
- **Apply:** write priorities into `auths/*.json` + `state.plan`; the running selector reads the new plan on next request. No restart.
- **Billing:** prefer `PLANNER_API_KEY` (a real API key, no subscription burn); else call Opus via the most-free account's OAuth. One call per boundary ⇒ negligible. Model `claude-opus-4-8` (override via env).
- **Fallback:** planner error/timeout → selector keeps using §5.1. The LLM only ever *refines* a system that already works.

## 6. Session correlation — the `CMUX_SURFACE_ID` linchpin

cmux exports `CMUX_SURFACE_ID` (+ `CMUX_WORKSPACE_ID`, `CMUX_CLAUDE_PID`) into every terminal. We exploit it three ways:
- **Launch:** a zsh-integration guard sets `ANTHROPIC_BASE_URL=http://127.0.0.1:3000/s/$CMUX_SURFACE_ID` when `CMUX_SURFACE_ID` is present (else Claude runs direct / `default` bucket). The proxy strips `/s/<id>` and uses it as the sticky key.
- **statusline:** reads `process.env.CMUX_SURFACE_ID` (inherited — statusline is a child of the claude process), looks up `state.sessions[surfaceId].account`, renders "this session → account B" + pool health (each account's 5h/7d dots, cooldowns).
- **cmux-resume:** already addresses sessions as `workspace:surface`; `state.sessions` keys align, and it consumes `state.pool.allCooling` + `earliest` to arm for the right reset and to `revive` cooldowns on fire.

**[VERIFY]** Claude Code must honor an `ANTHROPIC_BASE_URL` that contains a path prefix (append `/v1/...` to it, not discard the path). If it strips the path → fallback: per-surface port range (`:3000` + surface→port map) selected by the zsh guard.

## 7. State & storage

- `auths/<label>.json` — credentials + `priority`, mode `0600`, atomic writes, one file per account.
- `state.json` — derived/volatile: `accounts[].usage{used5h,reset5h,used7d,reset7d}`, `sessions{surfaceId→{account,lastSeen}}`, `plan{mode,priority,rationale,ts}`, `pool{allCooling,earliestResetAt}`. Written by proxy; read by statusline + cmux-resume. Atomic writes.
- Enrollment: `enroll` reads the current login from the macOS keychain (`Claude Code-credentials` → `claudeAiOauth`) or a pasted blob (`--file`) → writes `auths/<label>.json`.

## 8. cmux-resume's reduced role

- **Primary path gone:** mid-session 429 is handled by proxy failover; sessions no longer stall on a single account's cap.
- **Safety net only:** when `state.pool.allCooling` is true, the watcher arms for `pool.earliestResetAt (+60s)` and, on fire, (a) types `resume` into stalled surfaces (existing mechanism) and (b) clears proxy cooldowns (`accounts revive-all`, cooldown-only — dead accounts still need re-enroll).
- SKILL.md updated to describe the new trigger and the link to `state.json`.

## 9. Rollout phases

- **Phase 1 — working multi-account (no LLM):** per-file storage, background refresh loop, reset-aware deterministic selector, per-model cooldown, failover, `/s/<id>` session keying, `state.json`, enroll. Delivers the whole value of "never stall, switch accounts automatically."
- **Phase 2 — integrations:** statusline proxy segment (this-session account + pool); cmux-resume consumes `pool` + `revive-all`; zsh launch guard.
- **Phase 3 — Opus planner:** boundary trigger, Opus call, priority/mode injection, billing, fallback wiring.

## 10. Clarity scorecard (brownfield)

| Dimension | Score | Justification |
|-----------|-------|---------------|
| Goal clarity | 0.92 | Failover-primary + Opus-at-boundary + build-own-Claude-only all explicitly chosen by user |
| Constraint clarity | 0.85 | cmux env, OAuth refresh, statusline build, CLIProxyAPI patterns all inspected in-repo |
| Success-criteria clarity | 0.80 | "never stall, optimal switch across both windows+resets" is the measurable bar |
| Context clarity | 0.90 | Repo, memory, all three components, reference impl read first-hand |

Weighted sum ≈ 0.87 → **ambiguity ≈ 0.13 (< 0.2), all floors met → seed-ready.**

## 11. Defaults taken (reversal path)

1. Planner model `claude-opus-4-8` — env override.
2. Planner trigger = reset−60s + whole-pool-exhaustion — constants.
3. Planner billing = `PLANNER_API_KEY` if set, else most-free account OAuth — env.
4. Fallback selector = reset-aware effective-headroom — always present, `SELECTOR` env switches mode.
5. Session key = `CMUX_SURFACE_ID` via `/s/<id>` path prefix; per-port range if Claude strips the path.
6. Non-cmux sessions → `default` bucket (single sticky account).

## 12. Verified facts (2026-06-12, all three confirmed by live probe)

- **V1 ✓ Rate-limit headers — both windows present.** A real `POST /v1/messages` (plain client, `Bearer` + `anthropic-beta: oauth-2025-04-20` + Claude-Code system prompt) returned 200 with:
  - `anthropic-ratelimit-unified-5h-status/-5h-utilization/-5h-reset` (e.g. `allowed / 0.28 / 1781255400`)
  - `anthropic-ratelimit-unified-7d-status/-7d-utilization/-7d-reset` (e.g. `allowed / 0.25 / 1781809200`)
  - `anthropic-ratelimit-unified-representative-claim: five_hour` (the currently-binding window — feed directly to selector)
  - plus `-status`, `-reset`, `-overage-status`. → selector/planner input is complete with **zero extra polling**.
- **V2 ✓ Path-prefixed base URL honored.** `ANTHROPIC_BASE_URL=http://host:port/s/<id>` → Claude Code emits `HEAD /s/<id>` (reachability check) then `POST /s/<id>/v1/messages?beta=true`. Proxy strips `/s/<id>`, must answer `HEAD` on the base, and preserve the `?beta=true` query. `/s/<id>` keying is GO (no per-port fallback needed).
- **V3 ✓ Refresh endpoint + client_id confirmed; no uTLS needed.** Correct `TokenURL = https://api.anthropic.com/v1/oauth/token` (NOT `console.anthropic.com` — that host is CF-1010-blocked and was the scaffold's bug). `client_id = 9d1c250a-e61b-44d9-88ed-5944d1962f5e`. A bogus-token refresh returned `400 {"error":"invalid_grant"}` from a plain Python client → endpoint+id correct, plain Node refresh works. Reference (CLIProxyAPI) carries uTLS defensively but `api.anthropic.com` does not JA3-block our client.

**Implementation-affecting corrections captured:**
1. Scaffold `config.ts` `tokenEndpoint` must change `console.anthropic.com` → `api.anthropic.com/v1/oauth/token`.
2. Proxy must handle `HEAD` on `/s/<id>` (base reachability) and pass through the `?beta=true` query.
3. Selector consumes `representative-claim` to know the binding window without recomputing.

**Safety note for implementation:** never run a real refresh against the *primary live* account — refresh rotates the refresh token and would log out the running Claude Code session. Test refresh only with an enrolled throwaway/second account.
```
