// Account quota metadata only: no terminal session and no model inference.
import { execFile } from "node:child_process";
import os from "node:os";
import { findAgy } from "../setup.mjs";
import { agyWindow } from "../capture.mjs";
import { nowS, windowOf, installInfo } from "../util.mjs";
import { msg } from "../messages.mjs";

// Both reads together stay inside the 45 s the mods give the collector.
const QUOTA_MS = 35_000, CREDITS_MS = 8_000, TOTAL_MS = 40_000;

/** Supported read-only print command. Reject an agent response, cached session,
 *  or any unexpected execution rather than presenting it as an account read. */
function isCommandAnswer(payload, name) {
  return payload?.status === "SUCCESS" && payload?.command?.name === name &&
    payload?.num_turns === 0 && !payload?.conversation_id &&
    Object.values(payload?.usage ?? {}).every((n) => n === 0);
}

/** `/credits` answer -> AI credits. A reported 0 is a balance; a missing number is not. */
export function parseAgyCredits(payload) {
  const n = isCommandAnswer(payload, "credits") ? payload.command.data?.remaining_credits : null;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? { status: "ok", remaining: n } : { status: "unavailable" };
}

export function parseAgyQuota(payload, observed = nowS()) {
  if (!isCommandAnswer(payload, "usage")) return [];
  const windows = [];
  const groups = payload.command.data?.groups;
  for (const b of (Array.isArray(groups) ? groups : []).flatMap((g) => Array.isArray(g?.buckets) ? g.buckets : [])) {
    if (!b || typeof b.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(b.id)) continue;
    const frac = b.remaining_fraction;
    if (frac != null && (typeof frac !== "number" || !Number.isFinite(frac) || frac < 0 || frac > 1)) continue;
    const { label, dur } = agyWindow(b.id);
    const w = windowOf({ id: b.id, label, duration_min: dur,
      remaining: frac == null ? null : frac * 100, resets_at: b.reset_time });
    w.observed_at = observed;
    if (typeof b.remaining_amount === "number" && Number.isFinite(b.remaining_amount)) w.remaining_amount = b.remaining_amount;
    if (b.disabled === true) w.disabled = true;
    windows.push(w);
  }
  return windows.length ? [{ key: "agy-default", label: "기본", label_key: "default", plan: null,
    observed_at: observed, windows, credits: null, balance_usd: null, spend: null }] : [];
}

function readCommand(command, timeout) {
  return new Promise((resolve, reject) => {
    const recorded = installInfo().agy;
    const agy = process.env.HERDR_USAGE_AGY || (typeof recorded === "string" && recorded) ||
      findAgy();
    if (!agy) return reject(new Error("quota_command_failed"));
    // /usage and /credits are documented read-only print commands: zero agent
    // turns/tokens and no conversation. The CLI owns credential refresh.
    // Never substitute a natural-language prompt here.
    execFile(agy, ["-p", command, "--output-format", "json"],
      // The extra credit read must end on time, even if the CLI ignores SIGTERM.
      { cwd: os.homedir(), windowsHide: true, timeout, maxBuffer: 256 * 1024, killSignal: command === "/credits" ? "SIGKILL" : "SIGTERM" },
      (error, stdout) => {
        if (error) return reject(new Error("quota_command_failed"));
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error("quota_command_invalid")); }
      });
  });
}

/** The AI credit balance. Never throws: a failed read must not hide the quota. */
async function readCredits(read, timeout) {
  if (timeout < 1000) return { status: "unavailable" };
  try { return parseAgyCredits(await read("/credits", timeout)); } catch { return { status: "unavailable" }; }
}

export async function collectAgy({ read = readCommand, now = nowS, clock = Date.now } = {}) {
  const base = { method: "quota-api", groups: [], last_error: null };
  const started = clock();
  try {
    const payload = await read("/usage", QUOTA_MS);
    const observed = now();
    if (payload.error) {
      const connect = ["login_required", "http_401", "http_403"].includes(payload.error);
      return { ...base, status: connect ? "connect_needed" : "error",
        ...msg([connect ? "agy_login" : "agy_failed"]),
        last_error: /^[a-z0-9_]{1,40}$/.test(payload.error) ? payload.error : "quota_unavailable",
        retry_until: payload.error === "http_429" ? observed + (payload.retry_seconds || 300) : null };
    }
    const groups = parseAgyQuota(payload, observed);
    if (!groups.length) return { ...base, status: "unavailable", ...msg(["agy_no_quota"]) };
    // Read only after a valid /usage answer, not in parallel. agy 1.1.11 added print
    // answers for both commands at once, so that answer proves /credits is a command
    // here too; an agy without them would take the text as a prompt for the model.
    groups[0].ai_credits = await readCredits(read, Math.min(CREDITS_MS, TOTAL_MS - (clock() - started)));
    return { ...base, groups, status: "ok", ...msg(["agy_live"]) };
  } catch {
    return { ...base, status: "error", ...msg(["agy_failed"]), last_error: "quota_command_failed" };
  }
}
