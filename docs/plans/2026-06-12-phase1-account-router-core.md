# Plan — Phase 1: Claude Account Router Core (no LLM)

**Spec:** `docs/specs/2026-06-12-claude-account-router-design.md` §4,5.1,6,7,9(Phase 1),12
**Goal:** A working Node proxy that multiplexes ≥2 Claude OAuth accounts behind one path-prefixed `ANTHROPIC_BASE_URL`, refreshes tokens in the background, routes by reset-aware capacity, fails over on 429, and writes a shared `state.json`. No Opus planner, no statusline/cmux wiring (Phases 2–3).
**Out of scope:** Opus planner, statusline segment, cmux-resume wiring, zsh launch guard.
**Runtime:** Node 22 + TypeScript, run via `tsx` (no build). Deps already installed in scaffold.

## Pre-conditions (already true)
- `~/cc-account-proxy` exists with scaffold + deps (`tsx`, `typescript`, `@types/node`) installed.
- Current account enrolled (will be migrated to per-file in Task 3).
- Verified facts (spec §12): both 5h/7d headers present; `/s/<id>` honored; `TokenURL=api.anthropic.com/v1/oauth/token`, `client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e`.

## File map (Phase 1)
| File | Responsibility | Action |
|------|----------------|--------|
| `src/types.ts` | shared types (Account, Usage, Cooldown, StateFile) | create |
| `src/config.ts` | config + corrected endpoints + paths | rework |
| `src/credentialStore.ts` | per-file `auths/<label>.json` CRUD, atomic | rework |
| `src/usage.ts` | parse `anthropic-ratelimit-unified-*` → per-account snapshot | create |
| `src/cooldown.ts` | per-(account,model) cooldown map | create |
| `src/tokenManager.ts` | single-flight refresh + background loop, correct endpoint | rework |
| `src/selector.ts` | reset-aware capacity selector + sticky + fillfirst | rework |
| `src/state.ts` | write `state.json` SSOT (accounts/sessions/pool) | create |
| `src/proxy.ts` | `/s/<id>` parse, HEAD, `?beta` passthrough, failover loop, header scrape | rework |
| `src/index.ts` | wire + start refresh loop + listen | rework |
| `src/enroll.ts` | write `auths/<label>.json` | rework |
| `src/accounts-cli.ts` | list/revive/revive-all/remove over auths dir | rework |
| `test/*.test.ts` | unit tests (selector, usage, cooldown, store) | create |

Test runner: Node built-in `node:test` via `tsx`. Add script `"test": "tsx --test test/*.test.ts"`.

---

## Task 1 — Shared types

**File:** `src/types.ts` (create)

```ts
/** One Claude OAuth account, persisted as auths/<label>.json. */
export interface Account {
  label: string;
  accessToken: string;
  refreshToken: string;
  /** epoch ms access-token expiry. */
  expiresAt: number;
  scopes: string[];
  subscriptionType?: string;
  email?: string;
  /** selection tier; higher wins. Written by planner in Phase 3; default 0. */
  priority: number;
  /** refresh-token rejected → needs re-enroll. */
  dead?: boolean;
}

/** Live rate-limit snapshot scraped from response headers (per account). */
export interface Usage {
  /** 0..1 utilization. */
  used5h: number;
  used7d: number;
  /** epoch seconds (as returned). */
  reset5h: number;
  reset7d: number;
  /** "five_hour" | "seven_day" — the currently binding window. */
  binding: string;
  /** epoch ms when this snapshot was taken. */
  asOf: number;
}

/** Per-(account,model) cooldown deadline (epoch ms). */
export type CooldownKey = string; // `${label}::${model}`

export interface StateAccount {
  label: string;
  priority: number;
  dead: boolean;
  usage?: Usage;
  /** soonest cooldown deadline across models, epoch ms, 0 if none. */
  cooldownUntil: number;
  expiresInMs: number;
}

export interface StateFile {
  ts: number;
  accounts: StateAccount[];
  sessions: Record<string, { account: string; lastSeen: number }>;
  pool: { allCooling: boolean; earliestResetAt: number };
}
```

**Verify:** `cd ~/cc-account-proxy && npx tsc --noEmit` → "TypeScript compilation completed" (no errors from this file).

---

## Task 2 — Config with corrected endpoints and paths

**File:** `src/config.ts` (replace entire file)

```ts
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
} as const;
```

**Verify:** `npx tsc --noEmit` passes.

---

## Task 3 — Per-file credential store

**File:** `src/credentialStore.ts` (replace entire file)

```ts
import { readFile, writeFile, rename, chmod, readdir, unlink, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Account } from "./types.js";

/** One JSON file per account in authsDir. Refresh touches only its own file. */
export class CredentialStore {
  private dir: string;
  private cache = new Map<string, Account>();

  constructor(dir: string) {
    this.dir = dir;
  }

  private fileFor(label: string): string {
    return join(this.dir, `${label}.json`);
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const files = (await readdir(this.dir)).filter((f) => f.endsWith(".json"));
    this.cache.clear();
    for (const f of files) {
      try {
        const a = JSON.parse(await readFile(join(this.dir, f), "utf8")) as Account;
        if (a?.label) this.cache.set(a.label, a);
      } catch {
        /* skip malformed file */
      }
    }
  }

  list(): Account[] {
    return [...this.cache.values()];
  }

  get(label: string): Account | undefined {
    return this.cache.get(label);
  }

  async upsert(a: Account): Promise<void> {
    this.cache.set(a.label, a);
    await this.persist(a.label);
  }

  async update(label: string, patch: Partial<Account>): Promise<Account> {
    const cur = this.cache.get(label);
    if (!cur) throw new Error(`unknown account: ${label}`);
    const next = { ...cur, ...patch, label: cur.label };
    this.cache.set(label, next);
    await this.persist(label);
    return next;
  }

  async remove(label: string): Promise<void> {
    if (this.cache.delete(label)) {
      await unlink(this.fileFor(label)).catch(() => {});
    }
  }

  private async persist(label: string): Promise<void> {
    const a = this.cache.get(label);
    if (!a) return;
    const path = this.fileFor(label);
    const tmp = `${path}.${randomUUID()}.tmp`; // unique → no rename race on overlap
    await writeFile(tmp, JSON.stringify(a, null, 2), { mode: 0o600 });
    await rename(tmp, path);
    await chmod(path, 0o600).catch(() => {});
  }
}
```

**Verify:** `npx tsc --noEmit` passes.

---

## Task 4 — Migrate enroll to per-file

**File:** `src/enroll.ts` (replace entire file)

```ts
/**
 *   npm run enroll                    # current login from macOS keychain
 *   npm run enroll -- --label work    # under a chosen label
 *   npm run enroll -- --file blob.json --label alt
 * --file expects the claudeAiOauth JSON blob (keychain shape).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";
import type { Account } from "./types.js";

const run = promisify(execFile);

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function keychain(): Promise<string> {
  const { stdout } = await run("security", [
    "find-generic-password", "-s", "Claude Code-credentials", "-w",
  ]);
  return stdout.trim();
}

async function main() {
  const label = arg("label") ?? "current";
  const file = arg("file");
  const raw = file ? await readFile(file, "utf8") : await keychain();
  const o = JSON.parse(raw).claudeAiOauth;
  if (!o?.accessToken || !o?.refreshToken) {
    throw new Error("blob missing claudeAiOauth.accessToken/refreshToken");
  }
  const account: Account = {
    label,
    accessToken: o.accessToken,
    refreshToken: o.refreshToken,
    expiresAt: o.expiresAt,
    scopes: o.scopes ?? [],
    subscriptionType: o.subscriptionType,
    priority: 0,
    dead: false,
  };
  const store = new CredentialStore(config.authsDir);
  await store.load();
  await store.upsert(account);
  console.log(`enrolled "${label}" (${account.subscriptionType ?? "?"}); expires ${new Date(account.expiresAt).toISOString()}`);
  console.log(`accounts: ${store.list().map((a) => a.label).join(", ")}`);
}

main().catch((e) => { console.error(`enroll failed: ${e.message}`); process.exit(1); });
```

**Commands:**
```
cd ~/cc-account-proxy
rm -f accounts.json                       # drop old array store
npm run enroll -- --label sskys
ls -l auths/                               # expect auths/sskys.json, mode 600
```
**Expected:** `enrolled "sskys" (max); ...` and `auths/sskys.json` at `-rw-------`.

---

## Task 5 — Usage parser (rate-limit headers → snapshot)

**File:** `src/usage.ts` (create)

```ts
import type { Usage } from "./types.js";

/** Build a Usage snapshot from upstream response headers. Returns null if the
 *  unified rate-limit headers are absent (e.g. an error response without them). */
export function parseUsage(headers: Headers): Usage | null {
  const num = (k: string) => {
    const v = headers.get(k);
    if (v == null) return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const used5h = num("anthropic-ratelimit-unified-5h-utilization");
  const used7d = num("anthropic-ratelimit-unified-7d-utilization");
  const reset5h = num("anthropic-ratelimit-unified-5h-reset");
  const reset7d = num("anthropic-ratelimit-unified-7d-reset");
  if ([used5h, used7d, reset5h, reset7d].some((x) => Number.isNaN(x))) return null;
  return {
    used5h, used7d, reset5h, reset7d,
    binding: headers.get("anthropic-ratelimit-unified-representative-claim") ?? "five_hour",
    asOf: Date.now(),
  };
}
```

**File:** `test/usage.test.ts` (create)

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsage } from "../src/usage.js";

test("parseUsage reads both windows + binding", () => {
  const h = new Headers({
    "anthropic-ratelimit-unified-5h-utilization": "0.28",
    "anthropic-ratelimit-unified-7d-utilization": "0.25",
    "anthropic-ratelimit-unified-5h-reset": "1781255400",
    "anthropic-ratelimit-unified-7d-reset": "1781809200",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
  });
  const u = parseUsage(h)!;
  assert.equal(u.used5h, 0.28);
  assert.equal(u.used7d, 0.25);
  assert.equal(u.binding, "five_hour");
});

test("parseUsage returns null when headers absent", () => {
  assert.equal(parseUsage(new Headers()), null);
});
```

**Verify:** `npm test` → both tests pass.

---

## Task 6 — Cooldown registry (per account+model)

**File:** `src/cooldown.ts` (create)

```ts
import { config } from "./config.js";

/** Tracks per-(account,model) cooldown deadlines from 429 responses. */
export class CooldownRegistry {
  private map = new Map<string, number>(); // `${label}::${model}` -> epoch ms

  private key(label: string, model: string): string {
    return `${label}::${model}`;
  }

  /** Cool down (label,model). reset = epoch ms; falls back to default window. */
  set(label: string, model: string, until: number): void {
    this.map.set(this.key(label, model), until);
  }

  /** Parse a 429 response's reset hint into an epoch-ms deadline.
   *  NOTE: guard header presence BEFORE Number() — `Number(null) === 0` would
   *  otherwise pass `isFinite` and return `now` (no cooldown), defeating backoff
   *  in the common case where Anthropic sends the unified-reset header, not
   *  retry-after. */
  deadlineFrom(headers: Headers): number {
    const now = Date.now();
    const ra = headers.get("retry-after");
    if (ra != null && Number.isFinite(Number(ra))) return now + Number(ra) * 1000;
    const reset = headers.get("anthropic-ratelimit-unified-reset");
    if (reset != null && Number.isFinite(Number(reset))) {
      const n = Number(reset);
      return n > 1e12 ? n : n * 1000; // epoch ms vs epoch s
    }
    return now + config.defaultCooldownMs;
  }

  /** Is (label,model) currently cooling down? */
  cooling(label: string, model: string, now = Date.now()): boolean {
    const until = this.map.get(this.key(label, model));
    return until != null && until > now;
  }

  /** Soonest cooldown deadline for a label across all models (0 if none). */
  soonest(label: string, now = Date.now()): number {
    let min = 0;
    for (const [k, until] of this.map) {
      if (k.startsWith(`${label}::`) && until > now) {
        min = min === 0 ? until : Math.min(min, until);
      }
    }
    return min;
  }

  /** Clear all cooldowns (cmux-resume revive-all in Phase 2). */
  clearAll(): void {
    this.map.clear();
  }
}
```

**Verify:** `npx tsc --noEmit` passes.

---

## Task 7 — Reset-aware capacity selector

**File:** `src/selector.ts` (replace entire file)

```ts
import { config } from "./config.js";
import type { Account, Usage } from "./types.js";
import type { CooldownRegistry } from "./cooldown.js";

export interface UsageSource {
  get(label: string): Usage | undefined;
}

/** Effective binding headroom (0..1) for an account, reset-aware. */
function headroom(u: Usage | undefined, now: number): number {
  if (!u) return 1; // unknown usage = assume free (first request)
  const resetSoon = (resetSec: number) => resetSec * 1000 - now < config.replanLeadMs;
  const rem5h = resetSoon(u.reset5h) ? 1 : 1 - u.used5h;
  const rem7d = resetSoon(u.reset7d) ? 1 : 1 - u.used7d;
  return Math.min(rem5h, rem7d);
}

function eligible(a: Account, u: Usage | undefined, model: string, cd: CooldownRegistry, now: number): boolean {
  if (a.dead) return false;
  if (cd.cooling(a.label, model, now)) return false;
  if (u && (u.used5h >= config.utilCeiling || u.used7d >= config.utilCeiling)) return false;
  return true;
}

export class CapacitySelector {
  private store: { list(): Account[]; get(l: string): Account | undefined };
  private usage: UsageSource;
  private cd: CooldownRegistry;
  private pins = new Map<string, string>(); // session -> label
  private rrCursor = 0;

  constructor(
    store: { list(): Account[]; get(l: string): Account | undefined },
    usage: UsageSource,
    cd: CooldownRegistry,
  ) {
    this.store = store;
    this.usage = usage;
    this.cd = cd;
  }

  /** Pick an account for (session, model). exclude = labels already tried. */
  pick(session: string, model: string, exclude: Set<string> = new Set()): Account | null {
    const now = Date.now();

    // Sticky: keep the pinned account if still healthy enough.
    const pinned = this.pins.get(session);
    if (pinned && !exclude.has(pinned)) {
      const a = this.store.get(pinned);
      const u = this.usage.get(pinned);
      if (a && eligible(a, u, model, this.cd, now) && headroom(u, now) >= config.repinHeadroom) {
        return a;
      }
    }

    const pool = this.store.list().filter(
      (a) => !exclude.has(a.label) && eligible(a, this.usage.get(a.label), model, this.cd, now),
    );
    if (pool.length === 0) return null;

    // Best priority tier only.
    const topPriority = Math.max(...pool.map((a) => a.priority));
    const tier = pool.filter((a) => a.priority === topPriority);

    let chosen: Account;
    if (config.selector === "roundrobin") {
      tier.sort((a, b) => a.label.localeCompare(b.label));
      chosen = tier[this.rrCursor % tier.length]!;
      this.rrCursor++;
    } else if (config.selector === "fillfirst") {
      // Drain the lowest-headroom (but still eligible) account first to stagger windows.
      chosen = tier.reduce((lo, a) =>
        headroom(this.usage.get(a.label), now) < headroom(this.usage.get(lo.label), now) ? a : lo);
    } else {
      // reset-aware: most binding headroom wins; tie-break deterministic.
      chosen = tier.reduce((best, a) => {
        const ha = headroom(this.usage.get(a.label), now);
        const hb = headroom(this.usage.get(best.label), now);
        if (ha > hb) return a;
        if (ha === hb) return a.label < best.label ? a : best;
        return best;
      });
    }

    this.pins.set(session, chosen.label);
    return chosen;
  }

  /** Earliest reset across all accounts' binding windows (epoch ms), for the
   *  all-cooling 429 + cmux-resume signal. 0 if no usage known. */
  earliestReset(now = Date.now()): number {
    let min = 0;
    for (const a of this.store.list()) {
      const u = this.usage.get(a.label);
      if (!u) continue;
      const r = Math.min(u.reset5h, u.reset7d) * 1000;
      if (r > now) min = min === 0 ? r : Math.min(min, r);
    }
    return min;
  }
}
```

**File:** `test/selector.test.ts` (create)

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CapacitySelector } from "../src/selector.js";
import { CooldownRegistry } from "../src/cooldown.js";
import type { Account, Usage } from "../src/types.js";

function acct(label: string, priority = 0): Account {
  return { label, accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 1e7, scopes: [], priority };
}
function usage(used5h: number, used7d: number): Usage {
  const far = Math.floor(Date.now() / 1000) + 86400;
  return { used5h, used7d, reset5h: far, reset7d: far, binding: "five_hour", asOf: Date.now() };
}

test("reset-aware picks the most-headroom account", () => {
  const accts = [acct("a"), acct("b")];
  const u = new Map([["a", usage(0.9, 0.5)], ["b", usage(0.1, 0.2)]]);
  const store = { list: () => accts, get: (l: string) => accts.find((x) => x.label === l) };
  const sel = new CapacitySelector(store, { get: (l) => u.get(l) }, new CooldownRegistry());
  assert.equal(sel.pick("s1", "claude-x")!.label, "b");
});

test("sticky keeps pinned account until headroom drops", () => {
  const accts = [acct("a"), acct("b")];
  const u = new Map([["a", usage(0.5, 0.5)], ["b", usage(0.1, 0.1)]]);
  const store = { list: () => accts, get: (l: string) => accts.find((x) => x.label === l) };
  const sel = new CapacitySelector(store, { get: (l) => u.get(l) }, new CooldownRegistry());
  const first = sel.pick("s1", "m")!.label;            // picks b (most headroom)
  const again = sel.pick("s1", "m")!.label;            // stays pinned
  assert.equal(first, again);
});

test("excluded account triggers failover to next", () => {
  const accts = [acct("a"), acct("b")];
  const u = new Map([["a", usage(0.1, 0.1)], ["b", usage(0.2, 0.2)]]);
  const store = { list: () => accts, get: (l: string) => accts.find((x) => x.label === l) };
  const sel = new CapacitySelector(store, { get: (l) => u.get(l) }, new CooldownRegistry());
  const got = sel.pick("s1", "m", new Set(["a"]))!.label;
  assert.equal(got, "b");
});
```

**Verify:** `npm test` → 3 selector tests + usage tests pass.

---

## Task 8 — Token manager: correct endpoint + background refresh loop

**File:** `src/tokenManager.ts` (replace entire file)

```ts
import { config } from "./config.js";
import type { CredentialStore } from "./credentialStore.js";
import type { Account } from "./types.js";

export class TokenDeadError extends Error {}

interface RefreshResponse { access_token: string; refresh_token?: string; expires_in?: number; }

export class TokenManager {
  private store: CredentialStore;
  private inflight = new Map<string, Promise<Account>>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(store: CredentialStore) {
    this.store = store;
  }

  async getValidToken(label: string): Promise<string> {
    const a = this.store.get(label);
    if (!a) throw new Error(`unknown account: ${label}`);
    if (a.dead) throw new TokenDeadError(`account ${label} is dead`);
    if (a.expiresAt - Date.now() > config.refreshLeadMs) return a.accessToken;
    return (await this.refresh(label)).accessToken;
  }

  async forceRefresh(label: string): Promise<string> {
    return (await this.refresh(label, true)).accessToken;
  }

  /** Background loop: refresh any account within refreshLeadMs of expiry. */
  startLoop(): void {
    this.timer = setInterval(() => void this.tick(), config.refreshTickMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
    void this.tick();
  }
  stopLoop(): void { if (this.timer) clearInterval(this.timer); }

  private async tick(): Promise<void> {
    const now = Date.now();
    for (const a of this.store.list()) {
      if (a.dead) continue;
      if (a.expiresAt - now <= config.refreshLeadMs) {
        await this.refresh(a.label).catch(() => {}); // dead-marking handled inside
      }
    }
  }

  private refresh(label: string, force = false): Promise<Account> {
    // A forced refresh (401 recovery) must NOT coalesce onto a non-forced
    // in-flight promise that may early-return the still-cached token.
    if (!force) {
      const existing = this.inflight.get(label);
      if (existing) return existing;
    }
    const p = this.doRefresh(label, force).finally(() => {
      if (this.inflight.get(label) === p) this.inflight.delete(label);
    });
    this.inflight.set(label, p);
    return p;
  }

  private async doRefresh(label: string, force: boolean): Promise<Account> {
    const a = this.store.get(label);
    if (!a) throw new Error(`unknown account: ${label}`);
    if (a.dead) throw new TokenDeadError(`account ${label} is dead`);
    if (!force && a.expiresAt - Date.now() > config.refreshLeadMs) return a;

    let res: Response;
    try {
      res = await fetch(config.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-beta": config.oauthBeta },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: a.refreshToken,
          client_id: config.clientId,
        }),
      });
    } catch (e: any) {
      throw new Error(`refresh network error for ${label}: ${e?.message}`); // transient, not dead
    }

    if (res.status === 400 || res.status === 401) {
      await this.store.update(label, { dead: true });
      throw new TokenDeadError(`refresh rejected for ${label} (${res.status})`);
    }
    if (!res.ok) throw new Error(`refresh failed for ${label}: HTTP ${res.status}`);

    const data = (await res.json()) as RefreshResponse;
    return this.store.update(label, {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? a.refreshToken,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
      dead: false,
    });
  }
}
```

**Verify:** `npx tsc --noEmit` passes. (No live refresh test — would rotate the live token; refresh is exercised only with a throwaway 2nd account, see Task 12.)

---

## Task 9 — State writer (SSOT)

**File:** `src/state.ts` (create)

```ts
import { writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import type { CredentialStore } from "./credentialStore.js";
import type { CooldownRegistry } from "./cooldown.js";
import type { UsageSource } from "./selector.js";
import type { StateFile, StateAccount } from "./types.js";

type Sessions = Record<string, { account: string; lastSeen: number }>;

export class StateWriter {
  // Coalescing single-flight: the proxy fires write() fire-and-forget on every
  // request; concurrent calls must NOT race on the tmp file. Serialize, keeping
  // only the latest pending snapshot (last-write-wins).
  private writing = false;
  private pending: Sessions | null = null;

  constructor(
    private store: CredentialStore,
    private usage: UsageSource,
    private cd: CooldownRegistry,
    private earliestReset: () => number,
  ) {}

  async write(sessions: Sessions): Promise<void> {
    this.pending = sessions;
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.pending) {
        const s = this.pending;
        this.pending = null;
        await this.flush(s);
      }
    } finally {
      this.writing = false;
    }
  }

  private async flush(sessions: Sessions): Promise<void> {
    const now = Date.now();
    const accounts: StateAccount[] = this.store.list().map((a) => ({
      label: a.label,
      priority: a.priority,
      dead: !!a.dead,
      usage: this.usage.get(a.label),
      cooldownUntil: this.cd.soonest(a.label, now),
      expiresInMs: a.expiresAt - now,
    }));
    const allCooling = accounts.length > 0 && accounts.every(
      (a) => a.dead || (a.cooldownUntil && a.cooldownUntil > now),
    );
    const state: StateFile = {
      ts: now,
      accounts,
      sessions,
      pool: { allCooling, earliestResetAt: this.earliestReset() },
    };
    await mkdir(dirname(config.stateFile), { recursive: true });
    const tmp = `${config.stateFile}.${randomUUID()}.tmp`; // unique → no rename race
    await writeFile(tmp, JSON.stringify(state, null, 2));
    await rename(tmp, config.stateFile);
  }
}
```

**Verify:** `npx tsc --noEmit` passes.

---

## Task 10 — Proxy: /s/<id> parse, HEAD, ?beta passthrough, failover, header scrape

**File:** `src/proxy.ts` (replace entire file)

```ts
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { config } from "./config.js";
import { TokenManager, TokenDeadError } from "./tokenManager.js";
import type { CredentialStore } from "./credentialStore.js";
import type { CapacitySelector } from "./selector.js";
import type { CooldownRegistry } from "./cooldown.js";
import type { StateWriter } from "./state.js";
import { parseUsage } from "./usage.js";
import type { Usage } from "./types.js";

const STRIP = new Set([
  "host", "authorization", "x-api-key", "content-length", "connection",
  "proxy-connection", "keep-alive", "transfer-encoding", "accept-encoding",
]);

/** In-memory usage snapshots, exposed to the selector via UsageSource. */
export class UsageStore {
  private map = new Map<string, Usage>();
  get(label: string): Usage | undefined { return this.map.get(label); }
  set(label: string, u: Usage): void { this.map.set(label, u); }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Split "/s/<id>/v1/messages" → { session, rest:"/v1/messages" }. */
function parsePath(url: string): { session: string; rest: string } {
  const m = url.match(/^\/s\/([^/]+)(\/.*)?$/);
  if (m) return { session: decodeURIComponent(m[1]!), rest: m[2] ?? "/" };
  return { session: "default", rest: url };
}

function modelFromBody(body: Buffer): string {
  try { return JSON.parse(body.toString("utf8")).model ?? "unknown"; } catch { return "unknown"; }
}

function buildHeaders(req: IncomingMessage, token: string): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null || STRIP.has(k.toLowerCase())) continue;
    h.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  h.set("authorization", `Bearer ${token}`);
  const betas = new Set(
    (req.headers["anthropic-beta"] as string | undefined ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  );
  betas.add(config.oauthBeta);
  h.set("anthropic-beta", [...betas].join(","));
  return h;
}

export interface ProxyDeps {
  store: CredentialStore;
  tokens: TokenManager;
  selector: CapacitySelector;
  cooldown: CooldownRegistry;
  usage: UsageStore;
  state: StateWriter;
}

export function createProxy(d: ProxyDeps) {
  const sessions: Record<string, { account: string; lastSeen: number }> = {};

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const { session, rest } = parsePath(req.url ?? "/");

    // Base reachability check from Claude Code (HEAD /s/<id>) and our healthz.
    if (req.method === "HEAD" || rest === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(rest === "/healthz" ? JSON.stringify({ ok: true }) : "");
      return;
    }

    let body: Buffer;
    try { body = await readBody(req); } catch { res.writeHead(400).end("bad body"); return; }
    const model = modelFromBody(body);
    const tried = new Set<string>();

    for (let attempt = 0; attempt < 3; attempt++) {
      const acct = d.selector.pick(session, model, tried);
      if (!acct) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "300" });
        res.end(JSON.stringify({ error: { type: "all_accounts_cooling", earliestResetAt: d.selector.earliestReset() } }));
        return;
      }
      tried.add(acct.label);

      let token: string;
      try { token = await d.tokens.getValidToken(acct.label); }
      catch (e) {
        if (e instanceof TokenDeadError) continue;
        res.writeHead(502).end(`token error: ${(e as Error).message}`);
        return;
      }

      const target = config.upstreamBase + rest; // rest already carries ?beta=true
      let up: Response;
      try {
        up = await fetch(target, {
          method: req.method,
          headers: buildHeaders(req, token),
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
      } catch (e) { res.writeHead(502).end(`upstream error: ${(e as Error).message}`); return; }

      // Scrape rate-limit headers into the usage snapshot (any status that has them).
      const u = parseUsage(up.headers);
      if (u) d.usage.set(acct.label, u);

      if (up.status === 401 && attempt === 0) {
        try { await d.tokens.forceRefresh(acct.label); tried.delete(acct.label); } catch { /* dead → failover */ }
        continue;
      }
      if (up.status === 429) {
        d.cooldown.set(acct.label, model, d.cooldown.deadlineFrom(up.headers));
        await d.state.write({ ...sessions }).catch(() => {});
        continue;
      }

      sessions[session] = { account: acct.label, lastSeen: Date.now() };
      void d.state.write({ ...sessions }).catch(() => {});

      const headers: Record<string, string> = {};
      up.headers.forEach((v, k) => { if (k.toLowerCase() !== "content-encoding") headers[k] = v; });
      headers["x-proxy-account"] = acct.label;
      res.writeHead(up.status, headers);
      if (up.body) {
        const reader = up.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
      }
      res.end();
      return;
    }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "all_attempts_exhausted" } }));
  });
}
```

**Verify:** `npx tsc --noEmit` passes.

---

## Task 11 — Wire-up and accounts CLI

**File:** `src/index.ts` (replace entire file)

```ts
import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";
import { TokenManager } from "./tokenManager.js";
import { CooldownRegistry } from "./cooldown.js";
import { CapacitySelector } from "./selector.js";
import { StateWriter } from "./state.js";
import { createProxy, UsageStore } from "./proxy.js";

async function main() {
  const store = new CredentialStore(config.authsDir);
  await store.load();
  if (store.list().length === 0) {
    console.error(`No accounts in ${config.authsDir}. Run: npm run enroll`);
    process.exit(1);
  }

  const usage = new UsageStore();
  const cooldown = new CooldownRegistry();
  const tokens = new TokenManager(store);
  const selector = new CapacitySelector(store, usage, cooldown);
  const state = new StateWriter(store, usage, cooldown, () => selector.earliestReset());

  tokens.startLoop();
  const server = createProxy({ store, tokens, selector, cooldown, usage, state });
  server.listen(config.port, config.host, () => {
    console.log(`cc-account-proxy http://${config.host}:${config.port}  selector=${config.selector}`);
    console.log(`accounts: ${store.list().map((a) => a.label).join(", ")}`);
    console.log(`per-session base url: http://${config.host}:${config.port}/s/<CMUX_SURFACE_ID>`);
  });
}
main().catch((e) => { console.error(e); process.exit(1); });
```

**File:** `src/accounts-cli.ts` (replace entire file)

```ts
import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";

async function main() {
  const [cmd, label] = process.argv.slice(2);
  const store = new CredentialStore(config.authsDir);
  await store.load();
  switch (cmd) {
    case undefined:
    case "list":
      console.table(store.list().map((a) => ({
        label: a.label, sub: a.subscriptionType ?? "?", priority: a.priority,
        dead: !!a.dead, expiresInMin: Math.round((a.expiresAt - Date.now()) / 60000),
      })));
      break;
    case "revive":
      if (!label) throw new Error("usage: accounts revive <label>");
      await store.update(label, { dead: false });
      console.log(`revived ${label}`);
      break;
    case "remove":
      if (!label) throw new Error("usage: accounts remove <label>");
      await store.remove(label);
      console.log(`removed ${label}; now: ${store.list().map((a) => a.label).join(", ") || "(none)"}`);
      break;
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
```

**File:** `package.json` — add test script. Change the `"scripts"` block to include:
```json
"test": "tsx --test test/*.test.ts"
```

**Verify:** `npx tsc --noEmit` passes; `npm test` → all unit tests pass.

---

## Task 12 — End-to-end smoke (single account, then optional 2nd)

**Single-account live smoke (safe — uses access token, never forces refresh on the live account):**
```
cd ~/cc-account-proxy
npm start > /tmp/ccproxy.log 2>&1 &
sleep 2
curl -s http://127.0.0.1:3000/s/smoke/healthz          # → {"ok":true}
curl -sI http://127.0.0.1:3000/s/smoke                  # HEAD → 200
# real call through the proxy with this machine's own enrolled account:
ANTHROPIC_BASE_URL=http://127.0.0.1:3000/s/smoke \
  node -e 'fetch(process.env.ANTHROPIC_BASE_URL+"/v1/messages?beta=true",{method:"POST",headers:{"content-type":"application/json","anthropic-version":"2023-06-01"},body:JSON.stringify({model:"claude-haiku-4-5-20251001",max_tokens:1,system:"You are Claude Code, Anthropic'\''s official CLI for Claude.",messages:[{role:"user",content:"hi"}]})}).then(r=>r.text()).then(t=>console.log(t.slice(0,160)))'
cat /tmp/state.json 2>/dev/null || cat ~/cc-account-proxy/state.json   # accounts[].usage populated, sessions.smoke set
pkill -f "tsx src/index.ts"
```
**Expected:** healthz ok; HEAD 200; the message call returns a JSON `message` body; `state.json` shows `accounts[0].usage.used5h/used7d` populated (proves header scrape) and `sessions.smoke.account` set (proves session keying). `x-proxy-account` header present on the proxied response.

**Refresh path (only with a throwaway 2nd account — NEVER the primary):**
```
# After enrolling a disposable second account as label "alt":
npm run enroll -- --file /path/to/alt-blob.json --label alt
# Force its expiry to test the refresh round-trip without waiting:
node -e 'const{CredentialStore}=await import("./src/credentialStore.js")' # (manual: edit auths/alt.json expiresAt to past, restart)
# Watch /tmp/ccproxy.log for a successful refresh of "alt" on next routed request.
```
**Expected:** log shows `alt` refreshed (new expiresAt), `auths/alt.json` rewritten, no impact on `sskys`.

---

## Self-review

- **Spec coverage:** §4 patterns → Tasks 3 (per-file), 8 (bg refresh + correct endpoint), 6 (per-model cooldown), 7 (fillfirst/reset-aware), 10 (earliest-reset 429, retry-across-credentials); §5.1 selector → Task 7; §6 `/s/<id>`+HEAD+`?beta` → Task 10 (verified facts §12 honored); §7 storage/state → Tasks 3,9; §9 Phase 1 → all. Phases 2–3 explicitly out of scope.
- **Placeholder scan:** none — every task has full code, exact commands, expected output.
- **Type consistency:** `Account`, `Usage`, `StateFile`, `UsageSource`, `CooldownRegistry`, `CapacitySelector`, `TokenManager`, `CredentialStore`, `StateWriter`, `UsageStore` names match across Tasks 1,3,5,6,7,8,9,10,11.

## Independent review log (2026-06-12)

An independent reviewer reconstructed all 13 files into a scratch project, ran `tsc --noEmit` (clean), the unit tests (5/5), and a live mock-upstream exercise. Verdict: **APPROVE-WITH-FIXES**. Findings landed inline:
- **[high] StateWriter tmp race** (Task 9) — empirically 19/20 concurrent writes failed `ENOENT` (shared `${stateFile}.${pid}.tmp`). Fixed: per-write `randomUUID()` tmp + coalescing single-flight queue.
- **[med] CredentialStore.persist tmp** (Task 3) — same shared-tmp mechanism. Fixed: `randomUUID()` tmp.
- **[med] cooldown `Number(null)===0`** (Task 6) — missing `retry-after` returned `now` (no cooldown), defeating backoff for the common unified-reset 429. Fixed: guard header presence before `Number()`.
- **[low] forceRefresh coalescing** (Task 8) — fixed: forced refresh no longer joins a non-forced in-flight promise.
- **[low] 401 on attempt ≥ 1 passed through** (Task 10) — **accepted for Phase 1** (first-account 401 is the common path; later-account expired-token 401 is rare and surfaces as a normal error). Revisit if observed.

Clean per review: TS/NodeNext imports, `parsePath` (`?beta=true` survives), HEAD/healthz short-circuit, header stripping, failover loop (no off-by-one/infinite), refresh-token rotation (never lost), selector math + empty-pool guard, exact rate-limit header names.

## Verification gates (per task)
- After each code task: `npx tsc --noEmit` → clean.
- After Tasks 5,7: `npm test` → unit tests green.
- After Task 12: live smoke shows usage populated + session keyed + (2nd-account) refresh.

## Open follow-ups (Phase 2/3 — separate plans)
- Phase 2: statusline proxy segment (read `state.json` + `CMUX_SURFACE_ID`); cmux-resume consumes `pool.allCooling`/`earliestResetAt` + `revive-all`; zsh launch guard exporting `ANTHROPIC_BASE_URL=.../s/$CMUX_SURFACE_ID`.
- Phase 3: Opus planner sidecar (reset-boundary trigger, structured plan, priority/mode injection, `PLANNER_API_KEY` billing, deterministic fallback).
