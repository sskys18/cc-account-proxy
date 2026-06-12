import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { config } from "./config.js";
import { TokenManager, TokenDeadError } from "./tokenManager.js";
import type { CredentialStore } from "./credentialStore.js";
import type { CapacitySelector } from "./selector.js";
import type { CooldownRegistry } from "./cooldown.js";
import type { StateWriter } from "./state.js";
import type { Planner } from "./planner.js";
import { parseUsage } from "./usage.js";
import type { Usage } from "./types.js";

const STRIP = new Set([
  "host", "authorization", "x-api-key", "content-length", "connection",
  "proxy-connection", "keep-alive", "transfer-encoding", "accept-encoding",
]);

/** In-memory usage snapshots, exposed to the selector via UsageSource. */
export class UsageStore {
  private map = new Map<string, Usage>();
  get(label: string): Usage | undefined { return this.map.get(label); }
  set(label: string, u: Usage): void { this.map.set(label, u); }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Split "/s/<id>/v1/messages" → { session, rest:"/v1/messages" }. */
function parsePath(url: string): { session: string; rest: string } {
  const m = url.match(/^\/s\/([^/]+)(\/.*)?$/);
  if (m) return { session: decodeURIComponent(m[1]!), rest: m[2] ?? "/" };
  return { session: "default", rest: url };
}

function modelFromBody(body: Buffer): string {
  try { return JSON.parse(body.toString("utf8")).model ?? "unknown"; } catch { return "unknown"; }
}

function buildHeaders(req: IncomingMessage, token: string): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null || STRIP.has(k.toLowerCase())) continue;
    h.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  h.set("authorization", `Bearer ${token}`);
  const betas = new Set(
    (req.headers["anthropic-beta"] as string | undefined ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  );
  betas.add(config.oauthBeta);
  h.set("anthropic-beta", [...betas].join(","));
  return h;
}

export interface ProxyDeps {
  store: CredentialStore;
  tokens: TokenManager;
  selector: CapacitySelector;
  cooldown: CooldownRegistry;
  usage: UsageStore;
  state: StateWriter;
  planner: Planner;
}

export function createProxy(d: ProxyDeps) {
  const sessions: Record<string, { account: string; lastSeen: number }> = {};

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const { session, rest } = parsePath(req.url ?? "/");

    if (req.method === "POST" && rest === "/admin/revive-all") {
      d.cooldown.clearAll();
      void d.state.write({ ...sessions }).catch(() => {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ revived: true }));
      return;
    }

    // Base reachability check from Claude Code (HEAD /s/<id>) and our healthz.
    if (req.method === "HEAD" || rest === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(rest === "/healthz" ? JSON.stringify({ ok: true }) : "");
      return;
    }

    let body: Buffer;
    try { body = await readBody(req); } catch { res.writeHead(400).end("bad body"); return; }
    const model = modelFromBody(body);
    const tried = new Set<string>();

    for (let attempt = 0; attempt < 3; attempt++) {
      const acct = d.selector.pick(session, model, tried);
      if (!acct) {
        d.planner.poke();
        res.writeHead(429, { "content-type": "application/json", "retry-after": "300" });
        res.end(JSON.stringify({ error: { type: "all_accounts_cooling", earliestResetAt: d.selector.earliestReset() } }));
        return;
      }
      tried.add(acct.label);

      let token: string;
      try { token = await d.tokens.getValidToken(acct.label); }
      catch (e) {
        if (e instanceof TokenDeadError) continue;
        res.writeHead(502).end(`token error: ${(e as Error).message}`);
        return;
      }

      const target = config.upstreamBase + rest; // rest already carries ?beta=true
      let up: Response;
      try {
        up = await fetch(target, {
          method: req.method,
          headers: buildHeaders(req, token),
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
      } catch (e) { res.writeHead(502).end(`upstream error: ${(e as Error).message}`); return; }

      // Scrape rate-limit headers into the usage snapshot (any status that has them).
      const u = parseUsage(up.headers);
      if (u) d.usage.set(acct.label, u);

      if (up.status === 401 && attempt === 0) {
        try { await d.tokens.forceRefresh(acct.label); tried.delete(acct.label); } catch { /* dead → failover */ }
        continue;
      }
      if (up.status === 429) {
        d.cooldown.set(acct.label, model, d.cooldown.deadlineFrom(up.headers));
        await d.state.write({ ...sessions }).catch(() => {});
        continue;
      }

      sessions[session] = { account: acct.label, lastSeen: Date.now() };
      void d.state.write({ ...sessions }).catch(() => {});

      const headers: Record<string, string> = {};
      up.headers.forEach((v, k) => { if (k.toLowerCase() !== "content-encoding") headers[k] = v; });
      headers["x-proxy-account"] = acct.label;
      res.writeHead(up.status, headers);
      if (up.body) {
        const reader = up.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); }
      }
      res.end();
      return;
    }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "all_attempts_exhausted" } }));
  });
}
