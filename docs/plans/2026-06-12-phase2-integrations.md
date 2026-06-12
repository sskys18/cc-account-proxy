# Plan — Phase 2: Integrations (statusline · cmux-resume · launch)

**Spec:** `docs/specs/2026-06-12-claude-account-router-design.md` §6, §8, §9(Phase 2)
**Goal:** Wire the running proxy into the three consumers via `state.json` + `CMUX_SURFACE_ID`: statusline shows this-session account + pool; cmux-resume consumes the exhaustion signal and revives cooldowns; every cmux Claude session is routed through the proxy; the proxy stays alive via launchd.
**Touches 3 trees:** `~/cc-account-proxy` (admin endpoint), `~/Mine/claude-mine` (statusline, bun-built), `~/.claude` (cmux-resume watcher + SKILL) + `~/.zshrc` + a LaunchAgent.

## Task 1 — Proxy admin endpoint: revive cooldowns
Cooldowns live in-memory in the running proxy; cmux-resume is an external process, so the proxy must expose a control.

**File:** `~/cc-account-proxy/src/proxy.ts` — add, inside the request handler, BEFORE the `HEAD/healthz` block:
```ts
    // Admin: clear all in-memory cooldowns (cmux-resume calls this on a reset fire).
    if (req.method === "POST" && rest === "/admin/revive-all") {
      d.cooldown.clearAll();
      void d.state.write({}).catch(() => {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ revived: true }));
      return;
    }
```
`CooldownRegistry.clearAll()` already exists (Phase 1 Task 6). `d.state.write({})` refreshes state.json (sessions map is owned by the closure; passing `{}` is acceptable here since this endpoint only needs to refresh cooldown fields — NOTE: to avoid wiping the sessions view, pass the live sessions object instead). **Use the closure's `sessions`:** change the line to `void d.state.write({ ...sessions }).catch(() => {});`.

**Verify:** `cd ~/cc-account-proxy && npx tsc --noEmit` clean. With proxy running: `curl -s -X POST localhost:3000/admin/revive-all` → `{"revived":true}`.

## Task 2 — statusline proxy segment (claude-mine)
**File:** `~/Mine/claude-mine/src/render/proxy-line.ts` (create)
```ts
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { COLORS, colorize, gray, boldWhite } from '../utils/colors.js';
import { formatMinutes } from '../utils/formatters.js';

const STATE = process.env.CC_PROXY_STATE ?? join(homedir(), 'cc-account-proxy', 'state.json');
const SEP = ` ${gray('│')} `;

interface PAccount { label: string; dead: boolean; cooldownUntil: number; usage?: { used5h: number; used7d: number }; }
interface PState { ts: number; accounts: PAccount[]; sessions: Record<string, { account: string }>; pool: { allCooling: boolean }; }

function dotColor(a: PAccount, now: number): string {
  if (a.dead) return COLORS.boldRed;
  if (a.cooldownUntil > now) return COLORS.boldYellow;
  const u = a.usage;
  if (u && Math.max(u.used5h, u.used7d) >= 0.9) return COLORS.boldYellow;
  return COLORS.boldGreen;
}

/** Proxy pool line: this session's account + every account's health/util. Empty
 *  string (line dropped) when no proxy state file exists. */
export function renderProxyLine(): string {
  if (!existsSync(STATE)) return '';
  let s: PState;
  try { s = JSON.parse(readFileSync(STATE, 'utf-8')); } catch { return ''; }
  if (!s.accounts?.length) return '';
  const now = Date.now();
  const surface = process.env.CMUX_SURFACE_ID;
  const mine = surface ? s.sessions?.[surface]?.account : undefined;

  const parts: string[] = [`${gray('proxy')} ${mine ? boldWhite(mine) : gray('—')}`];
  for (const a of s.accounts) {
    const u = a.usage;
    const pct = u ? Math.round(Math.max(u.used5h, u.used7d) * 100) : undefined;
    let seg = `${colorize('●', dotColor(a, now))} ${gray(a.label)}`;
    if (pct != null) seg += ` ${gray(`${pct}%`)}`;
    if (a.cooldownUntil > now) seg += ` ${gray(formatMinutes(a.cooldownUntil - now))}`;
    parts.push(seg);
  }
  if (now - s.ts > 120_000) parts.push(gray('stale'));
  return parts.join(SEP);
}
```
**Confirm `boldWhite` is exported** from `src/utils/colors.ts` (it is — used by session-line). If not, add `export function boldWhite`.

**File:** `~/Mine/claude-mine/src/render/index.ts` — add import and line:
```ts
import { renderProxyLine } from './proxy-line.js';
```
and insert `renderProxyLine(),` into the `lines` array AFTER `renderClaudeLine(ctx)` and before `renderCodexLine(ctx)`.

**Build:** `cd ~/Mine/claude-mine && bun run build` → updates `dist/index.js` (symlinked to `~/.claude/bin/statusline.js`).
**Verify:** `echo '{"model":{"display_name":"Opus"},"cwd":"/tmp","context_window":{"context_window_size":200000,"current_usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}},"cost":{}}' | CC_PROXY_STATE=~/cc-account-proxy/state.json bun ~/Mine/claude-mine/dist/index.js` → output includes a `proxy <acct> ● sskys NN%` line.

## Task 3 — cmux-resume link (revive on fire)
**File:** `~/.claude/scripts/cmux-resume-watcher.sh` — find the success path of `--fire-now`/in-pane fire (after the "done(send)" log line). Add a guarded proxy revive:
```bash
# cc-account-proxy: a limit reset means cooled-down accounts are usable again.
if command -v nc >/dev/null 2>&1 && nc -z 127.0.0.1 3000 2>/dev/null; then
  curl -s -X POST http://127.0.0.1:3000/admin/revive-all >/dev/null 2>&1 \
    && echo "$(date +%H:%M:%S) proxy: revived cooldowns" >> "$LOG"
fi
```
(Use the script's existing `$LOG` variable; if named differently, match it.)

**File:** `~/.claude/skills/cmux-resume/SKILL.md` — add a short note under a new `## Multi-account proxy link` heading: on a reset fire the watcher POSTs `/admin/revive-all` to the cc-account-proxy so failover accounts uncool; the proxy's `state.json` `pool.allCooling`/`earliestResetAt` is the authoritative whole-pool-exhausted signal.

**Verify:** `bash -n ~/.claude/scripts/cmux-resume-watcher.sh` (syntax ok); `~/.claude/scripts/cmux-resume-watcher.sh --dry-run` still lists targets without error.

## Task 4 — zsh launch guard
**File:** `~/.zshrc` — append:
```zsh
# Route Claude Code through cc-account-proxy per cmux surface (only when the
# proxy is actually up, so a down proxy never breaks `claude`).
if [[ -n "$CMUX_SURFACE_ID" ]] && nc -z 127.0.0.1 3000 2>/dev/null; then
  export ANTHROPIC_BASE_URL="http://127.0.0.1:3000/s/$CMUX_SURFACE_ID"
fi
```
**Verify:** `zsh -ic 'echo $ANTHROPIC_BASE_URL'` in a shell WITH `CMUX_SURFACE_ID` set and proxy up → prints the `/s/<id>` URL; with proxy down → empty (claude falls back to direct).

## Task 5 — launchd keep-alive
**File:** `~/Library/LaunchAgents/com.sskys.cc-account-proxy.plist` (create)
```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.sskys.cc-account-proxy</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/sskys/.bun/bin/bun</string>
    <string>x</string><string>tsx</string><string>src/index.ts</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/sskys/cc-account-proxy</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/Users/sskys/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/local/bin</string></dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/tmp/cc-account-proxy.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/cc-account-proxy.err.log</string>
</dict></plist>
```
(If `tsx` is not resolvable via `bun x`, fall back to ProgramArguments using the repo's local binary: `/Users/sskys/cc-account-proxy/node_modules/.bin/tsx` `src/index.ts` with node on PATH.)

**Load:** `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.sskys.cc-account-proxy.plist` (or `launchctl load` on older macOS).
**Verify:** `sleep 2; curl -s localhost:3000/s/x/healthz` → `{"ok":true}`; `launchctl print gui/$(id -u)/com.sskys.cc-account-proxy | grep state` → running.

## Self-review / gates
- Spec §6 (statusline reads CMUX_SURFACE_ID + state) → Task 2; §8 (cmux revive + pool signal) → Task 3; §9 Phase 2 (launch routing) → Tasks 4,5; admin control prerequisite → Task 1.
- After Task 1: `tsc --noEmit` clean. After Task 2: statusline render smoke shows the line. After Tasks 3/4: `bash -n` / `zsh -ic` clean. After Task 5: healthz via launchd.
- No secrets touched; `state.json` already gitignored.

## Rollback notes
- zsh guard: delete the appended block. launchd: `launchctl bootout gui/$(id -u)/com.sskys.cc-account-proxy`. statusline: revert proxy-line + rebuild. All reversible.
