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
