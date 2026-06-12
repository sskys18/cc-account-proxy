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
