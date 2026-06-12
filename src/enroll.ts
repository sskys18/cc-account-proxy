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
