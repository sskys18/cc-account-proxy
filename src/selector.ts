/**
 * Account selection is intentionally pluggable — the policy (round-robin,
 * least-recently-used, weighted, ...) is expected to keep changing. Everything
 * downstream depends only on the Selector interface, never on a concrete one.
 */
import type { Account, CredentialStore } from "./credentialStore.js";

export interface Selector {
  /**
   * Pick an account for this session. `exclude` lists labels already tried
   * this request (failover). Returns null when no healthy account remains.
   */
  pick(sessionId: string, exclude?: Set<string>): Account | null;
}

function healthy(a: Account, now: number): boolean {
  if (a.dead) return false;
  if (a.cooldownUntil && a.cooldownUntil > now) return false;
  return true;
}

/** Stateless rotation across all healthy accounts. */
export class RoundRobinSelector implements Selector {
  private store: CredentialStore;
  private cursor = 0;

  constructor(store: CredentialStore) {
    this.store = store;
  }

  pick(_sessionId: string, exclude?: Set<string>): Account | null {
    const now = Date.now();
    const pool = this.store
      .list()
      .filter((a) => healthy(a, now) && !exclude?.has(a.label));
    if (pool.length === 0) return null;
    const chosen = pool[this.cursor % pool.length]!;
    this.cursor = (this.cursor + 1) % Math.max(pool.length, 1);
    return chosen;
  }
}

/**
 * Pins a session to one account (prompt-cache economics: cache is per-account,
 * so bouncing a session wastes cache hits). Only re-picks when the pinned
 * account is unhealthy or explicitly excluded. Delegates fresh picks to a base
 * strategy so the rotation policy stays swappable.
 */
export class StickySelector implements Selector {
  private store: CredentialStore;
  private base: Selector;
  private pins = new Map<string, string>(); // sessionId -> label

  constructor(store: CredentialStore, base: Selector) {
    this.store = store;
    this.base = base;
  }

  pick(sessionId: string, exclude?: Set<string>): Account | null {
    const now = Date.now();
    const pinned = this.pins.get(sessionId);
    if (pinned && !exclude?.has(pinned)) {
      const a = this.store.get(pinned);
      if (a && healthy(a, now)) return a;
    }
    const next = this.base.pick(sessionId, exclude);
    if (next) this.pins.set(sessionId, next.label);
    return next;
  }
}

export function buildSelector(
  kind: "round-robin" | "sticky",
  store: CredentialStore,
): Selector {
  const rr = new RoundRobinSelector(store);
  return kind === "sticky" ? new StickySelector(store, rr) : rr;
}
