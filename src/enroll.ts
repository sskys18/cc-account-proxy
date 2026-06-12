/**
 * Enroll an account into the store.
 *
 *   npm run enroll                 # read current login from macOS keychain
 *   npm run enroll -- --label work # same, stored under label "work"
 *   npm run enroll -- --file cred.json --label alt
 *
 * --file expects the raw `claudeAiOauth` JSON blob (the same shape Claude Code
 * keeps in the keychain). Use it to add a SECOND account: log in as that
 * account in a throwaway Claude Code, copy its keychain blob out, pass it here.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { config } from "./config.js";
import { CredentialStore, type Account } from "./credentialStore.js";

const run = promisify(execFile);

interface OAuthBlob {
  claudeAiOauth: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scopes: string[];
    subscriptionType?: string;
  };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function readKeychain(): Promise<string> {
  const { stdout } = await run("security", [
    "find-generic-password",
    "-s",
    "Claude Code-credentials",
    "-w",
  ]);
  return stdout.trim();
}

async function main() {
  const label = arg("label") ?? "current";
  const file = arg("file");

  const raw = file ? await readFile(file, "utf8") : await readKeychain();
  const blob = JSON.parse(raw) as OAuthBlob;
  const o = blob.claudeAiOauth;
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
    dead: false,
  };

  const store = new CredentialStore(config.accountsFile);
  await store.load();
  await store.upsert(account);

  const exp = new Date(account.expiresAt).toISOString();
  console.log(`enrolled "${label}" (${account.subscriptionType ?? "?"}), token expires ${exp}`);
  console.log(`store: ${config.accountsFile}`);
  console.log(`accounts now: ${store.list().map((a) => a.label).join(", ")}`);
}

main().catch((e) => {
  console.error(`enroll failed: ${e.message}`);
  process.exit(1);
});
