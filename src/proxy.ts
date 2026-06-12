/**
 * The HTTP front door. Raw node:http (no framework) so we can stream SSE
 * responses back untouched. Request bodies are small enough to buffer; that
 * buffer lets us derive a stable session id for sticky selection.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { TokenManager, TokenDeadError } from "./tokenManager.js";
import type { CredentialStore } from "./credentialStore.js";
import type { Selector } from "./selector.js";

/** Hop-by-hop + auth headers we must not forward verbatim. */
const STRIP = new Set([
  "host",
  "authorization",
  "x-api-key",
  "content-length",
  "connection",
  "proxy-connection",
  "keep-alive",
  "transfer-encoding",
  "accept-encoding",
]);

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Session id for sticky selection. Prefer an explicit header; otherwise hash
 * the request "identity" (system prompt + model) so one Claude Code session
 * lands on one account across turns. Falls back to "default".
 */
function sessionId(req: IncomingMessage, body: Buffer): string {
  const explicit = req.headers["x-proxy-session"];
  if (typeof explicit === "string" && explicit) return explicit;
  try {
    const json = JSON.parse(body.toString("utf8"));
    const sys = typeof json.system === "string" ? json.system : JSON.stringify(json.system ?? "");
    const seed = `${json.model ?? ""}:${sys.slice(0, 2048)}`;
    if (seed.length > 2) return createHash("sha256").update(seed).digest("hex").slice(0, 16);
  } catch {
    /* non-JSON body (e.g. GET) -> default bucket */
  }
  return "default";
}

function buildHeaders(req: IncomingMessage, token: string): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null || STRIP.has(k.toLowerCase())) continue;
    h.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  h.set("authorization", `Bearer ${token}`);
  // Ensure the OAuth beta flag is present (merge with any client-sent value).
  const existing = req.headers["anthropic-beta"];
  const betas = new Set(
    (Array.isArray(existing) ? existing.join(",") : existing ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  betas.add(config.oauthBeta);
  h.set("anthropic-beta", [...betas].join(","));
  return h;
}

/** Parse a rate-limit reset into a cooldown deadline (epoch ms). */
function cooldownUntil(res: Response): number {
  const reset = res.headers.get("anthropic-ratelimit-unified-reset")
    ?? res.headers.get("x-ratelimit-reset")
    ?? res.headers.get("retry-after");
  if (reset) {
    const n = Number(reset);
    if (Number.isFinite(n)) {
      // retry-after is seconds-from-now; *-reset is usually epoch seconds.
      return n > 1e6 ? n * 1000 : Date.now() + n * 1000;
    }
  }
  return Date.now() + config.defaultCooldownMs;
}

export interface ProxyDeps {
  store: CredentialStore;
  tokens: TokenManager;
  selector: Selector;
}

export function createProxy({ store, tokens, selector }: ProxyDeps) {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url === "/healthz") {
      const accts = store.list().map((a) => ({
        label: a.label,
        dead: !!a.dead,
        cooldownMs: a.cooldownUntil ? Math.max(0, a.cooldownUntil - Date.now()) : 0,
        expiresInMs: a.expiresAt - Date.now(),
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accounts: accts }, null, 2));
      return;
    }

    let body: Buffer;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(400).end("bad request body");
      return;
    }

    const sid = sessionId(req, body);
    const tried = new Set<string>();

    // Up to 3 account attempts (current + 2 failovers) before giving up.
    for (let attempt = 0; attempt < 3; attempt++) {
      const acct = selector.pick(sid, tried);
      if (!acct) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "no healthy account available" }));
        return;
      }
      tried.add(acct.label);

      let token: string;
      try {
        token = await tokens.getValidToken(acct.label);
      } catch (e) {
        if (e instanceof TokenDeadError) continue; // try next account
        res.writeHead(502).end(`token error: ${(e as Error).message}`);
        return;
      }

      const target = config.upstreamBase + (req.url ?? "");
      let upstream: Response;
      try {
        upstream = await fetch(target, {
          method: req.method,
          headers: buildHeaders(req, token),
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
      } catch (e) {
        res.writeHead(502).end(`upstream error: ${(e as Error).message}`);
        return;
      }

      // Surprise 401 -> token may be stale despite our skew; force one refresh.
      if (upstream.status === 401 && attempt === 0) {
        try {
          await tokens.forceRefresh(acct.label);
          tried.delete(acct.label); // allow an immediate retry on same account
        } catch {
          /* dead -> falls through to failover */
        }
        continue;
      }

      // Rate limited -> cool this account down and fail over.
      if (upstream.status === 429) {
        await store.update(acct.label, { cooldownUntil: cooldownUntil(upstream) });
        continue;
      }

      // Success path: stream the response straight back.
      const headers: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() === "content-encoding") return;
        headers[k] = v;
      });
      headers["x-proxy-account"] = acct.label;
      res.writeHead(upstream.status, headers);
      if (upstream.body) {
        const reader = upstream.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
      }
      res.end();
      return;
    }

    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "all account attempts exhausted" }));
  });
}
