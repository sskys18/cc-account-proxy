import type { Usage } from "./types.js";

/** Build a Usage snapshot from upstream response headers. Returns null if the
 *  unified rate-limit headers are absent (e.g. an error response without them). */
export function parseUsage(headers: Headers): Usage | null {
  const num = (k: string) => {
    const v = headers.get(k);
    if (v == null) return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const used5h = num("anthropic-ratelimit-unified-5h-utilization");
  const used7d = num("anthropic-ratelimit-unified-7d-utilization");
  const reset5h = num("anthropic-ratelimit-unified-5h-reset");
  const reset7d = num("anthropic-ratelimit-unified-7d-reset");
  if ([used5h, used7d, reset5h, reset7d].some((x) => Number.isNaN(x))) return null;
  return {
    used5h, used7d, reset5h, reset7d,
    binding: headers.get("anthropic-ratelimit-unified-representative-claim") ?? "five_hour",
    asOf: Date.now(),
  };
}
