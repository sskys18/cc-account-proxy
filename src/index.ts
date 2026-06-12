import { config } from "./config.js";
import { CredentialStore } from "./credentialStore.js";
import { TokenManager } from "./tokenManager.js";
import { CooldownRegistry } from "./cooldown.js";
import { CapacitySelector } from "./selector.js";
import { StateWriter } from "./state.js";
import { Planner } from "./planner.js";
import { createProxy, UsageStore } from "./proxy.js";

async function main() {
  const store = new CredentialStore(config.authsDir);
  await store.load();
  if (store.list().length === 0) {
    console.error(`No accounts in ${config.authsDir}. Run: npm run enroll`);
    process.exit(1);
  }

  const usage = new UsageStore();
  const cooldown = new CooldownRegistry();
  const tokens = new TokenManager(store);
  const selector = new CapacitySelector(store, usage, cooldown);
  const planner = new Planner(store, usage, selector);
  const state = new StateWriter(store, usage, cooldown, () => selector.earliestReset());

  tokens.startLoop();
  planner.start();
  const server = createProxy({ store, tokens, selector, cooldown, usage, state, planner });
  server.listen(config.port, config.host, () => {
    console.log(`cc-account-proxy http://${config.host}:${config.port}  selector=${config.selector}`);
    console.log(`accounts: ${store.list().map((a) => a.label).join(", ")}`);
    console.log(`per-session base url: http://${config.host}:${config.port}/s/<CMUX_SURFACE_ID>`);
  });
}
main().catch((e) => { console.error(e); process.exit(1); });
