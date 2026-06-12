/** Wire everything together and listen. */
import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";
import { TokenManager } from "./tokenManager.js";
import { buildSelector } from "./selector.js";
import { createProxy } from "./proxy.js";

async function main() {
  const store = new CredentialStore(config.accountsFile);
  await store.load();

  const accounts = store.list();
  if (accounts.length === 0) {
    console.error(
      `No accounts in ${config.accountsFile}. Enroll one first:\n  npm run enroll`,
    );
    process.exit(1);
  }

  const tokens = new TokenManager(store);
  const selector = buildSelector(config.selector, store);
  const server = createProxy({ store, tokens, selector });

  server.listen(config.port, config.host, () => {
    console.log(
      `cc-account-proxy listening on http://${config.host}:${config.port}`,
    );
    console.log(`  selector : ${config.selector}`);
    console.log(`  accounts : ${accounts.map((a) => a.label).join(", ")}`);
    console.log(`  upstream : ${config.upstreamBase}`);
    console.log(`\nPoint Claude Code at it:`);
    console.log(`  export ANTHROPIC_BASE_URL=http://${config.host}:${config.port}`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
