/**
 * On-disk credential store. Holds one record per account. Writes are atomic
 * (temp file + rename) because a torn write to a rotated refresh token would
 * lock us out of the account permanently.
 */
import { readFile, writeFile, rename, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Account {
  /** Stable human label, e.g. "sskys", "work", "alt". Used as the key. */
  label: string;
  accessToken: string;
  refreshToken: string;
  /** epoch ms when accessToken expires. */
  expiresAt: number;
  scopes: string[];
  subscriptionType?: string;
  /** Set when refresh fails terminally (refresh token revoked). */
  dead?: boolean;
  /** epoch ms until which this account is rate-limit cooled-down. */
  cooldownUntil?: number;
}

interface StoreShape {
  accounts: Account[];
}

export class CredentialStore {
  private path: string;
  private cache: Map<string, Account> = new Map();

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (e: any) {
      if (e?.code === "ENOENT") {
        this.cache = new Map();
        return;
      }
      throw e;
    }
    const data = JSON.parse(raw) as StoreShape;
    this.cache = new Map(data.accounts.map((a) => [a.label, a]));
  }

  list(): Account[] {
    return [...this.cache.values()];
  }

  get(label: string): Account | undefined {
    return this.cache.get(label);
  }

  /** Insert or replace an account, then persist atomically. */
  async upsert(account: Account): Promise<void> {
    this.cache.set(account.label, account);
    await this.persist();
  }

  /** Mutate one account in place and persist. Throws if label is unknown. */
  async update(label: string, patch: Partial<Account>): Promise<Account> {
    const cur = this.cache.get(label);
    if (!cur) throw new Error(`unknown account: ${label}`);
    const next = { ...cur, ...patch, label: cur.label };
    this.cache.set(label, next);
    await this.persist();
    return next;
  }

  /** Remove an account and persist. No-op if absent. */
  async remove(label: string): Promise<void> {
    if (this.cache.delete(label)) await this.persist();
  }

  private async persist(): Promise<void> {
    const body = JSON.stringify(
      { accounts: [...this.cache.values()] } satisfies StoreShape,
      null,
      2,
    );
    const tmp = join(dirname(this.path), `.accounts.${process.pid}.tmp`);
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, this.path);
    await chmod(this.path, 0o600).catch(() => {});
  }
}
