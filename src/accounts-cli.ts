import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";

async function main() {
  const [cmd, label] = process.argv.slice(2);
  const store = new CredentialStore(config.authsDir);
  await store.load();
  switch (cmd) {
    case undefined:
    case "list":
      console.table(store.list().map((a) => ({
        label: a.label, sub: a.subscriptionType ?? "?", priority: a.priority,
        dead: !!a.dead, expiresInMin: Math.round((a.expiresAt - Date.now()) / 60000),
      })));
      break;
    case "revive":
      if (!label) throw new Error("usage: accounts revive <label>");
      await store.update(label, { dead: false });
      console.log(`revived ${label}`);
      break;
    case "remove":
      if (!label) throw new Error("usage: accounts remove <label>");
      await store.remove(label);
      console.log(`removed ${label}; now: ${store.list().map((a) => a.label).join(", ") || "(none)"}`);
      break;
    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
