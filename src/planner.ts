import { config } from "./config.js";
import type { CredentialStore } from "./credentialStore.js";
import type { CapacitySelector, UsageSource } from "./selector.js";
import type { Plan, SelectorMode } from "./types.js";

const MODES: SelectorMode[] = ["reset-aware", "fillfirst", "roundrobin"];

/** In-process strategic planner. Fires ~replanLead before the next reset
 *  boundary, asks Opus for {mode, priorities}, applies them. Never refreshes
 *  a token; skips the cycle if no currently-valid credential is available. */
export class Planner {
  private timer?: ReturnType<typeof setTimeout>;
  private lastRun = 0;

  constructor(
    private store: CredentialStore,
    private usage: UsageSource,
    private selector: CapacitySelector,
  ) {}

  start(): void {
    if (!config.plannerEnabled) {
      console.log("planner: disabled (PLANNER_ENABLED=0)");
      return;
    }
    this.scheduleNext();
  }
  stop(): void { if (this.timer) clearTimeout(this.timer); }

  /** Debounced trigger for unexpected whole-pool exhaustion. */
  poke(): void {
    if (!config.plannerEnabled) return;
    if (Date.now() - this.lastRun < config.plannerMinIntervalMs) return;
    void this.runPlan().finally(() => this.scheduleNext());
  }

  private scheduleNext(): void {
    if (this.timer) clearTimeout(this.timer);
    const now = Date.now();
    let boundary = Infinity;
    for (const a of this.store.list()) {
      const u = this.usage.get(a.label);
      if (!u) continue;
      for (const r of [u.reset5h * 1000, u.reset7d * 1000]) {
        if (r > now && r < boundary) boundary = r;
      }
    }
    const target = boundary === Infinity
      ? now + config.plannerIdleIntervalMs
      : boundary - config.replanLeadMs;
    const fireIn = Math.max(config.plannerMinIntervalMs, target - now);
    this.timer = setTimeout(() => {
      void this.runPlan().finally(() => this.scheduleNext());
    }, fireIn);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  /** Pick a credential WITHOUT forcing a refresh. Returns auth headers or null. */
  private authHeaders(): Record<string, string> | null {
    if (config.plannerApiKey) {
      return { "x-api-key": config.plannerApiKey, "anthropic-version": "2023-06-01" };
    }
    const now = Date.now();
    // most-free account whose token is valid without a refresh
    const candidates = this.store.list()
      .filter((a) => !a.dead && a.expiresAt - now > config.refreshLeadMs)
      .sort((a, b) => {
        const ua = this.usage.get(a.label), ub = this.usage.get(b.label);
        const fa = ua ? 1 - Math.max(ua.used5h, ua.used7d) : 1;
        const fb = ub ? 1 - Math.max(ub.used5h, ub.used7d) : 1;
        return fb - fa;
      });
    const a = candidates[0];
    if (!a) return null;
    return {
      authorization: `Bearer ${a.accessToken}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": config.oauthBeta,
    };
  }

  private buildPrompt(): string {
    const now = Date.now();
    const rows = this.store.list().map((a) => {
      const u = this.usage.get(a.label);
      return {
        label: a.label, priority: a.priority, dead: !!a.dead,
        used5h: u?.used5h ?? null, used7d: u?.used7d ?? null,
        reset5h_in_min: u ? Math.round((u.reset5h * 1000 - now) / 60000) : null,
        reset7d_in_min: u ? Math.round((u.reset7d * 1000 - now) / 60000) : null,
      };
    });
    return [
      "You are the capacity planner for a Claude account-router proxy.",
      "Choose how to route requests across these accounts until the next reset boundary,",
      "optimizing to NEVER hit a hard limit while making full use of capacity.",
      "Consider BOTH the 5h and 7d windows AND their reset timings: an account whose 5h",
      "resets very soon has effectively more near-term capacity; the 7d window is the",
      "scarce long-term ceiling — preserve accounts whose 7d is nearly exhausted and",
      "resets far away by giving them LOWER priority.",
      "",
      "Selector modes:",
      "- reset-aware: route to the account with the most binding headroom (default, balanced)",
      "- fillfirst: drain one account fully before the next (staggers rolling windows)",
      "- roundrobin: even spread",
      "",
      `Accounts: ${JSON.stringify(rows)}`,
      "",
      "Respond with ONLY a JSON object, no prose, of the exact shape:",
      `{"mode":"reset-aware|fillfirst|roundrobin","accounts":[{"label":"<label>","priority":<int, higher=preferred>}],"rationale":"<one sentence>"}`,
    ].join("\n");
  }

  private parsePlan(text: string): Plan | null {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    let obj: any;
    try { obj = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
    if (!MODES.includes(obj?.mode)) return null;
    if (!Array.isArray(obj?.accounts)) return null;
    const accounts = obj.accounts
      .filter((x: any) => typeof x?.label === "string" && Number.isFinite(Number(x?.priority)))
      .map((x: any) => ({ label: x.label, priority: Math.trunc(Number(x.priority)) }));
    return { mode: obj.mode, accounts, rationale: String(obj.rationale ?? "") };
  }

  async runPlan(): Promise<void> {
    this.lastRun = Date.now();
    if (this.store.list().length === 0) return;
    const headers = this.authHeaders();
    if (!headers) { console.log("planner: skip — no valid credential (no refresh allowed)"); return; }

    let plan: Plan | null = null;
    try {
      const res = await fetch(config.upstreamBase + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          model: config.plannerModel,
          max_tokens: 512,
          system: "You are Claude Code, Anthropic's official CLI for Claude.",
          messages: [{ role: "user", content: this.buildPrompt() }],
        }),
      });
      if (!res.ok) { console.log(`planner: opus call HTTP ${res.status} — keeping current strategy`); return; }
      const data: any = await res.json();
      const text = Array.isArray(data?.content)
        ? data.content.map((c: any) => (c?.type === "text" ? c.text : "")).join("")
        : "";
      plan = this.parsePlan(text);
    } catch (e) {
      console.log(`planner: error ${(e as Error).message} — keeping current strategy`);
      return;
    }
    if (!plan) { console.log("planner: unparseable plan — keeping current strategy"); return; }

    // Apply: selector mode + per-account priority (persisted).
    this.selector.setMode(plan.mode);
    for (const p of plan.accounts) {
      if (this.store.get(p.label)) await this.store.update(p.label, { priority: p.priority }).catch(() => {});
    }
    console.log(`planner: mode=${plan.mode} priorities=${plan.accounts.map((a) => `${a.label}:${a.priority}`).join(",")} — ${plan.rationale}`);
  }
}
