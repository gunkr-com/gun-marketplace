# Recipe: herdr-usage

The brief this build follows, for rebuilding it from scratch or adapting it to another Herdr version.

## Goal

Show, at a glance in Herdr's status bar, how much of each AI subscription window is left (Codex, Claude Code, Antigravity, Ollama Cloud), and on click a popup with every window, its reset time and when the value was observed. Never invent a number: unknown stays unknown, a passed reset waits for a new value, and old data never looks fresh.

## Pieces

1. **Status bar mod** (`gun-usage-bar`): a copy of what Herdr's shipped `workspace-status` shows (machine, branch, agents, "needs you", palette hint) plus one chip per source with its remaining percent. It narrows to the lowest window, then to icons only, as the bar gets narrower. Runs the collector every 60 s with `exec`; clicking opens the popup; `open` and `refresh` commands.
2. **Detail mod** (`gun-usage-detail`): a dialog overlay listing each source's windows with remaining/used bars, reset time and countdown, observation time and method, source status, credits beyond the plan, and a manual refresh that shares the new snapshot with the bar.
3. **Layout** (`gun-usage`): Herdr's `main` layout with the `status` block pointed at the bar. Shipped mods and layouts stay untouched.
4. **Collector** (`bin/herdr-usage snapshot`): one Node.js script, no dependencies, single-flight with a lock. Writes a normalized snapshot (`schema: 1`, per-source `status`, `method`, `observed_at`, `stale_after_s`, `groups[].windows[]`).
   - Codex: a short-lived `codex app-server`, `account/rateLimits/read`, bounded time, process group killed (Windows: only its PID tree via taskkill); fallback to the newest `rate_limits` event in session rollouts with the event's own timestamp.
   - Claude Code: `GET /api/oauth/usage` with the CLI's own login. `extra_usage` in the same answer gives on, off, out of credits (`disabled_reason`) or unknown when missing; amounts are minor units scaled by `decimal_places`, left out when the unit is missing. Never derive a balance from the monthly limit.
   - Antigravity: `agy -p /usage --output-format json`, then `-p /credits` for `remaining_credits`. Send `/credits` only after a valid `/usage` command answer (zero turns and tokens): an older CLI would run it as a prompt. 23 s and 15 s limits per run, ended with SIGKILL without waiting for the CLI's pipes, 40 s together, inside the mods' 45 s. A temporary failure (time limit, the CLI's own deadline, a nonzero exit without an answer) is tried once more when time is left, and marks the result so the next run reads again instead of after 5 minutes (twice in a row at most). Rate limits, sign-in problems and model replies are never retried. Keep fixed cause codes only, never the CLI's text. A failed credit read is "unavailable" with its reason, never 0, never an earlier balance, and leaves the quota as is.
   - Ollama Cloud: `GET /api/balance`, device-key signature or `OLLAMA_API_KEY` Bearer. Local Ollama by HTTP only.
   - Network sources automatically every 5 minutes (Claude OAuth every 15), forced refresh at most once a minute and restarting the automatic clock, 429 `Retry-After` honored, last good values kept with their original time.
5. **Statusline capture** for Claude Code and agy: Windows uses a Node.js wrapper that captures locally after the original command exits; macOS/Linux use a POSIX `sh` wrapper set as `statusLine.command` runs the original command with identical stdin, stdout, stderr and exit code, then hands the payload to `herdr-usage capture` in the background. The capture keeps a whitelist (rate limits, context percent, model name, cwd folder name, hashed session id, Herdr terminal id) in a 0600 file per session, and moves `observed_at` only when the quota values change.
6. **Display language**: the mods show English or Korean from one shared `i18n.js`, with the language the installer baked in. They rebuild window and account names from the locale-neutral parts of the snapshot (source, window id, duration, `label_key`, `message_codes`), so values cached by earlier versions with Korean `label` and `message_ko` still read correctly; names from a service or the person are shown as they are. The collector keeps writing `label` and `message_ko` for older readers.
7. **Installer**: checks before writing (options, platform, Node.js, Herdr home, `herdr-app`, name collisions, settings formatting, main layout, window, `herdr-app check` of the staged mods); edits only the `statusLine` key with an atomic, re-read-before-rename write; keeps the original value apart; idempotent; saves the display language (`--language en|ko`; otherwise the saved one, Korean for installs made before it was saved, English for new installs); an uninstaller that restores only while the wrapper is still in place.

## Herdr APIs used

`exec`, `readTextFile`, `appHome`, `openOverlay`, `closeOverlay`, `shared`/`setShared`, `focused`, `panes`, `spaces`, `agents`, `keys`, `theme`, `nextCommand`, `run("app.palette")`; gpui-kit `View`, `div`, `svg`, `image`, `h_flex`, `v_flex`, `on_size_change`. Commands: `herdr-app check`, `herdr-app status`, `herdr-app do layout.switch`.

## Network and programs

The mods run the collector with `exec`. The collector runs `codex app-server` and the `agy` print commands `/usage` and `/credits`, and calls `api.anthropic.com` (and `platform.claude.com` to renew an expired file login), `ollama.com` and `127.0.0.1:11434`. It reads `~/.ollama/id_ed25519` to sign the Ollama request and Codex session files under `$CODEX_HOME`. It calls no model.
