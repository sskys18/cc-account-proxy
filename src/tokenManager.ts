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
