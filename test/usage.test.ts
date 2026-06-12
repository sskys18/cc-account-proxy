import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsage } from "../src/usage.js";

test("parseUsage reads both windows + binding", () => {
  const h = new Headers({
    "anthropic-ratelimit-unified-5h-utilization": "0.28",
    "anthropic-ratelimit-unified-7d-utilization": "0.25",
    "anthropic-ratelimit-unified-5h-reset": "1781255400",
    "anthropic-ratelimit-unified-7d-reset": "1781809200",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
  });
  const u = parseUsage(h)!;
  assert.equal(u.used5h, 0.28);
  assert.equal(u.used7d, 0.25);
  assert.equal(u.binding, "five_hour");
});

test("parseUsage returns null when headers absent", () => {
  assert.equal(parseUsage(new Headers()), null);
});
