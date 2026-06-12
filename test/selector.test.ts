import { test } from "node:test";
import assert from "node:assert/strict";
import { CapacitySelector } from "../src/selector.js";
import { CooldownRegistry } from "../src/cooldown.js";
import type { Account, Usage } from "../src/types.js";

function acct(label: string, priority = 0): Account {
  return { label, accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 1e7, scopes: [], priority };
}
function usage(used5h: number, used7d: number): Usage {
  const far = Math.floor(Date.now() / 1000) + 86400;
  return { used5h, used7d, reset5h: far, reset7d: far, binding: "five_hour", asOf: Date.now() };
}

test("reset-aware picks the most-headroom account", () => {
  const accts = [acct("a"), acct("b")];
  const u = new Map([["a", usage(0.9, 0.5)], ["b", usage(0.1, 0.2)]]);
  const store = { list: () => accts, get: (l: string) => accts.find((x) => x.label === l) };
  const sel = new CapacitySelector(store, { get: (l) => u.get(l) }, new CooldownRegistry());
  assert.equal(sel.pick("s1", "claude-x")!.label, "b");
});

test("sticky keeps pinned account until headroom drops", () => {
  const accts = [acct("a"), acct("b")];
  const u = new Map([["a", usage(0.5, 0.5)], ["b", usage(0.1, 0.1)]]);
  const store = { list: () => accts, get: (l: string) => accts.find((x) => x.label === l) };
  const sel = new CapacitySelector(store, { get: (l) => u.get(l) }, new CooldownRegistry());
  const first = sel.pick("s1", "m")!.label;            // picks b (most headroom)
  const again = sel.pick("s1", "m")!.label;            // stays pinned
  assert.equal(first, again);
});

test("excluded account triggers failover to next", () => {
  const accts = [acct("a"), acct("b")];
  const u = new Map([["a", usage(0.1, 0.1)], ["b", usage(0.2, 0.2)]]);
  const store = { list: () => accts, get: (l: string) => accts.find((x) => x.label === l) };
  const sel = new CapacitySelector(store, { get: (l) => u.get(l) }, new CooldownRegistry());
  const got = sel.pick("s1", "m", new Set(["a"]))!.label;
  assert.equal(got, "b");
});
