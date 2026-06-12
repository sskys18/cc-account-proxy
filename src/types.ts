/** One Claude OAuth account, persisted as auths/<label>.json. */
export interface Account {
  label: string;
  accessToken: string;
  refreshToken: string;
  /** epoch ms access-token expiry. */
  expiresAt: number;
  scopes: string[];
  subscriptionType?: string;
  email?: string;
  /** selection tier; higher wins. Written by planner in Phase 3; default 0. */
  priority: number;
  /** refresh-token rejected → needs re-enroll. */
  dead?: boolean;
}

/** Live rate-limit snapshot scraped from response headers (per account). */
export interface Usage {
  /** 0..1 utilization. */
  used5h: number;
  used7d: number;
  /** epoch seconds (as returned). */
  reset5h: number;
  reset7d: number;
  /** "five_hour" | "seven_day" — the currently binding window. */
  binding: string;
  /** epoch ms when this snapshot was taken. */
  asOf: number;
}

/** Per-(account,model) cooldown deadline (epoch ms). */
export type CooldownKey = string; // `${label}::${model}`

export interface StateAccount {
  label: string;
  priority: number;
  dead: boolean;
  usage?: Usage;
  /** soonest cooldown deadline across models, epoch ms, 0 if none. */
  cooldownUntil: number;
  expiresInMs: number;
}

export interface StateFile {
  ts: number;
  accounts: StateAccount[];
  sessions: Record<string, { account: string; lastSeen: number }>;
  pool: { allCooling: boolean; earliestResetAt: number };
}

export type SelectorMode = "reset-aware" | "fillfirst" | "roundrobin";

export interface Plan {
  mode: SelectorMode;
  accounts: { label: string; priority: number }[];
  rationale: string;
}
