import { config } from "./config.js";
import type { Account, Usage, SelectorMode } from "./types.js";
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
  private mode: SelectorMode = config.selector;
  setMode(m: SelectorMode): void { this.mode = m; }
  getMode(): SelectorMode { return this.mode; }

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
    if (this.mode === "roundrobin") {
      tier.sort((a, b) => a.label.localeCompare(b.label));
      chosen = tier[this.rrCursor % tier.length]!;
      this.rrCursor++;
    } else if (this.mode === "fillfirst") {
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
