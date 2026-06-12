/**
 * Tiny account admin CLI.
 *   npm run accounts -- list
 *   npm run accounts -- revive <label>   # clear dead + cooldown
 *   npm run accounts -- remove <label>
 */
import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";

async function main() {
  const [cmd, label] = process.argv.slice(2);
  const store = new CredentialStore(config.accountsFile);
  await store.load();

  switch (cmd) {
    case "list":
    case undefined: {
      const rows = store.list().map((a) => ({
        label: a.label,
        sub: a.subscriptionType ?? "?",
        dead: !!a.dead,
        cooldownMs: a.cooldownUntil ? Math.max(0, a.cooldownUntil - Date.now()) : 0,
        expiresInMin: Math.round((a.expiresAt - Date.now()) / 60000),
      }));
      console.table(rows);
      break;
    }
    case "revive": {
      if (!label) throw new Error("usage: accounts revive <label>");
      await store.update(label, { dead: false, cooldownUntil: undefined });
      console.log(`revived ${label}`);
      break;
    }
    case "remove": {
      if (!label) throw new Error("usage: accounts remove <label>");
      await store.remove(label);
      const now = store.list().map((a) => a.label).join(", ") || "(none)";
      console.log(`removed ${label}; now: ${now}`);
      break;
    }
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
