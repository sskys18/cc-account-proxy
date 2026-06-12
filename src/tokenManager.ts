/**
 * Per-account token lifecycle. The whole point of the proxy lives here:
 *  - return a valid access token, refreshing proactively before expiry
 *  - single-flight: N concurrent requests for the same account trigger ONE
 *    refresh, not N (a refresh-token race revokes the rotated token)
 *  - persist the rotated refresh token atomically the instant it arrives
 *  - mark an account dead (not silently retry) when refresh is rejected
 */
import { config } from "./config.js";
import type { Account, CredentialStore } from "./credentialStore.js";

interface RefreshResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number; // seconds
}

export class TokenDeadError extends Error {}

export class TokenManager {
  private store: CredentialStore;
  /** label -> in-flight refresh promise (single-flight gate). */
  private inflight = new Map<string, Promise<Account>>();

  constructor(store: CredentialStore) {
    this.store = store;
  }

  /** Return a non-expired access token, refreshing if needed. */
  async getValidToken(label: string): Promise<string> {
    const acct = this.store.get(label);
    if (!acct) throw new Error(`unknown account: ${label}`);
    if (acct.dead) throw new TokenDeadError(`account ${label} is dead`);

    const fresh = acct.expiresAt - Date.now() > config.refreshSkewMs;
    if (fresh) return acct.accessToken;
    const refreshed = await this.refresh(label);
    return refreshed.accessToken;
  }

  /** Force a refresh regardless of expiry (used on a surprise 401). */
  async forceRefresh(label: string): Promise<string> {
    const acct = await this.refresh(label, true);
    return acct.accessToken;
  }

  private refresh(label: string, force = false): Promise<Account> {
    const existing = this.inflight.get(label);
    if (existing) return existing;

    const p = this.doRefresh(label, force).finally(() => {
      this.inflight.delete(label);
    });
    this.inflight.set(label, p);
    return p;
  }

  private async doRefresh(label: string, force: boolean): Promise<Account> {
    const acct = this.store.get(label);
    if (!acct) throw new Error(`unknown account: ${label}`);
    if (acct.dead) throw new TokenDeadError(`account ${label} is dead`);

    // Re-check inside the gate: a prior single-flight refresh may have already
    // produced a fresh token while we were queued.
    if (!force && acct.expiresAt - Date.now() > config.refreshSkewMs) {
      return acct;
    }

    let res: Response;
    try {
      res = await fetch(config.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: acct.refreshToken,
          client_id: config.clientId,
        }),
      });
    } catch (e: any) {
      // Network error: transient, do NOT kill the account.
      throw new Error(`refresh network error for ${label}: ${e?.message}`);
    }

    if (res.status === 400 || res.status === 401) {
      // Refresh token rejected -> terminal. Mark dead so we stop hammering.
      await this.store.update(label, { dead: true });
      const text = await res.text().catch(() => "");
      throw new TokenDeadError(`refresh rejected for ${label} (${res.status}): ${text}`);
    }
    if (!res.ok) {
      throw new Error(`refresh failed for ${label}: HTTP ${res.status}`);
    }

    const data = (await res.json()) as RefreshResponse;
    const expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    // Persist the (possibly rotated) refresh token immediately and atomically.
    return this.store.update(label, {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? acct.refreshToken,
      expiresAt,
      dead: false,
    });
  }
}
