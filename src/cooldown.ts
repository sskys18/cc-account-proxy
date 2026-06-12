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
