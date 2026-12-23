// Account quota metadata only: no terminal session and no model inference.
import { spawn } from "node:child_process";
import os from "node:os";
import { findAgy } from "../setup.mjs";
import { agyWindow } from "../capture.mjs";
import { nowS, windowOf, installInfo } from "../util.mjs";
import { msg } from "../messages.mjs";

// The mods end the collector after 45 s, so every read here ends within TOTAL_MS.
// One /usage try covers the CLI's own 20 s deadline; /credits has needed more than 11 s.
const USAGE_MS = 23_000, CREDITS_MS = 15_000, TOTAL_MS = 40_000;
// A temporary failure is tried once more when at least RETRY_MIN_MS would be left for it.
const TRIES = 2, RETRY_WAIT_MS = 1_000, RETRY_MIN_MS = 4_000;

// Why a read failed, as fixed codes. The CLI's own text and error names are only
// matched against these, never kept or shown.
const TRANSIENT = new Set(["quota_timeout", "quota_deadline_exceeded", "quota_command_failed"]);
const FAILURES = new Set([...TRANSIENT, "quota_command_invalid", "quota_cli_missing"]);
const fail = (code, transient = false) => Object.assign(new Error(code), { transient });
const failureCode = (e) => (FAILURES.has(e?.message) ? e.message : "quota_command_failed");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Words may be joined by a space, "_" or "-": the CLI prints sentences, an answer names tokens.
const RATE_RE = /\b(?:http|status|code)[\W_]{0,3}429\b|resource[ _-]?exhausted|rate[ _-]?limit|too[ _-]many[ _-]requests/i;
const AUTH_RE = /\b(?:http|status|code)[\W_]{0,3}40[13]\b|unauthenticated|permission[ _-]?denied|silent[ _-]auth[ _-]failed|auth[ _-]error|auth[ _-]timed[ _-]out|authentication[ _-]failed|login[ _-]required|not[ _-]logged[ _-]in|couldn't log in/i;
const DEADLINE_RE = /deadline[ _-]?exceeded|timed[ _-]?out|time[ _-]?out/i;

/** The fixed code for what a failed run printed or an answer named as its error.
 *  Rate limits and sign-in problems are told apart so they are not tried again. */
export function agyFailure(text, other = "quota_command_failed") {
  const t = String(text ?? "");
  if (RATE_RE.test(t)) return "http_429";
  if (AUTH_RE.test(t)) return "login_required";
  return DEADLINE_RE.test(t) ? "quota_deadline_exceeded" : other;
}

/** The model was involved (a turn, a conversation or tokens): not a command answer, never asked for again. */
const modelReply = (p) => p?.num_turns > 0 || Boolean(p?.conversation_id) ||
  (p?.usage != null && typeof p.usage === "object" && Object.values(p.usage).some((n) => n > 0));

/** When a rate-limited read may be sent again: the answer's own wait (a week at
 *  most, so a broken number cannot stop the reads for good), else 5 minutes. */
function retryAt(payload, observed) {
  const n = Number(payload.retry_seconds);
  return observed + (Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 7 * 86_400) : 300);
}

/** Supported read-only print command. Reject an agent response, cached session,
 *  or any unexpected execution rather than presenting it as an account read. */
function isCommandAnswer(payload, name) {
  return payload?.status === "SUCCESS" && payload?.command?.name === name &&
    payload?.num_turns === 0 && !payload?.conversation_id &&
    Object.values(payload?.usage ?? {}).every((n) => n === 0);
}

/** `/credits` answer -> AI credits. A reported 0 is a balance; an answer without
 *  a number is "not reported"; anything that is not the command's answer is invalid. */
export function parseAgyCredits(payload) {
  if (!isCommandAnswer(payload, "credits")) return { status: "unavailable", reason: "quota_command_invalid" };
  const n = payload.command.data?.remaining_credits;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? { status: "ok", remaining: n } : { status: "unavailable", reason: "not_reported" };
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

const MAX_OUTPUT = 256 * 1024;

/** Run the CLI once and settle within `timeout`, whatever the CLI does. It is
 *  ended with SIGKILL (after SIGTERM it can wait on its own shutdown) and its
 *  pipes are dropped, because a process it started may keep them open. What it
 *  printed before that is still read: an answer, a rate limit or a sign-in
 *  problem printed by a CLI that then does not exit is not a reason to retry. */
export function runAgy(file, args, timeout) {
  return new Promise((resolve, reject) => {
    let timer = null, settled = false, child = null, out = "", err = "";
    const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const end = () => {
      try { child.kill("SIGKILL"); } catch {}
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy();
      child.unref();
    };
    const finish = (exited, timedOut) => {
      let payload = null;
      try { payload = JSON.parse(out); } catch {}
      if (exited === 0) return payload === null ? settle(reject, fail("quota_command_invalid")) : settle(resolve, payload);
      // A model's reply is not a command answer; do not ask for it again.
      if (modelReply(payload)) return settle(reject, fail("quota_command_invalid"));
      // Rate limit or sign-in, in the answer or the error text: an answer, not a failure to retry.
      const named = typeof payload?.error === "string" ? agyFailure(payload.error, null) : null;
      const code = named === "http_429" || named === "login_required" ? named : agyFailure(`${err}\n${out}`);
      if (code === "http_429" || code === "login_required") return settle(resolve, { error: code, retry_seconds: payload?.retry_seconds });
      // The whole answer was printed before a CLI that did not exit was ended.
      if (timedOut && payload !== null && typeof payload === "object" && !payload.error) return settle(resolve, payload);
      settle(reject, fail(timedOut ? "quota_timeout" : code, true));
    };
    try {
      child = spawn(file, args, { cwd: os.homedir(), windowsHide: true });
    } catch {
      return reject(fail("quota_cli_missing"));
    }
    child.on("error", (e) => settle(reject, e?.code === "ENOENT" || e?.code === "EACCES" ? fail("quota_cli_missing") : fail("quota_command_failed", true)));
    child.stdout?.setEncoding("utf8").on("data", (d) => {
      out += d;
      // Too much output is not a command answer; do not ask for it again.
      if (out.length > MAX_OUTPUT) { end(); settle(reject, fail("quota_command_invalid")); }
    });
    child.stderr?.setEncoding("utf8").on("data", (d) => { if (err.length < MAX_OUTPUT) err += d; });
    child.on("close", (code) => finish(code, false));
    timer = setTimeout(() => { end(); finish(null, true); }, Math.max(0, timeout));
  });
}

// /usage and /credits are documented read-only print commands: zero agent
// turns/tokens and no conversation. The CLI owns credential refresh.
// Never substitute a natural-language prompt here.
export const commandReader = (file, before = []) => (command, timeout) =>
  runAgy(file, [...before, "-p", command, "--output-format", "json"], timeout);

function readCommand(command, timeout) {
  const recorded = installInfo().agy;
  const agy = process.env.HERDR_USAGE_AGY || (typeof recorded === "string" && recorded) || findAgy();
  return agy ? commandReader(agy)(command, timeout) : Promise.reject(fail("quota_cli_missing"));
}

/** Read one command, once more after a temporary failure when the time left allows it.
 *  An error the answer names comes back as { error: <fixed code>, retry_seconds }. */
async function readWithRetry(read, command, perTry, t) {
  for (let tries = 1; ; tries++) {
    try {
      const payload = await read(command, Math.min(perTry, t.left()));
      if (!payload?.error) return payload;
      if (modelReply(payload)) throw fail("quota_command_invalid");
      const code = agyFailure(typeof payload.error === "string" ? payload.error : "", "quota_unavailable");
      if (code === "quota_deadline_exceeded") throw fail(code, true);
      return { error: code, retry_seconds: payload.retry_seconds };
    } catch (e) {
      if (e?.transient !== true || tries >= TRIES || t.left() - RETRY_WAIT_MS < RETRY_MIN_MS) throw e;
      await t.wait(RETRY_WAIT_MS);
    }
  }
}

/** The AI credit balance. Never throws: a failed read must not hide the quota.
 *  An earlier balance is never carried over: nothing in the answers says which
 *  account it belonged to. `reason` says why there is no number. */
async function readCredits(read, t, now) {
  if (t.left() < 1000) return { credits: { status: "unavailable", reason: "quota_timeout" } };
  try {
    const payload = await readWithRetry(read, "/credits", CREDITS_MS, t);
    if (!payload?.error) return { credits: parseAgyCredits(payload) };
    return { credits: { status: "unavailable", reason: payload.error },
      retry_until: payload.error === "http_429" ? retryAt(payload, now()) : null };
  } catch (e) {
    return { credits: { status: "unavailable", reason: failureCode(e) } };
  }
}

export async function collectAgy({ read = readCommand, now = nowS, clock = Date.now, wait = sleep } = {}) {
  const base = { method: "quota-api", groups: [], last_error: null };
  const started = clock();
  const t = { left: () => TOTAL_MS - (clock() - started), wait };
  try {
    const payload = await readWithRetry(read, "/usage", USAGE_MS, t);
    const observed = now();
    if (payload.error) {
      const connect = payload.error === "login_required";
      return { ...base, status: connect ? "connect_needed" : "error",
        ...msg([connect ? "agy_login" : "agy_failed"]), last_error: payload.error,
        retry_until: payload.error === "http_429" ? retryAt(payload, observed) : null };
    }
    const groups = parseAgyQuota(payload, observed);
    if (!groups.length) return { ...base, status: "unavailable", ...msg(["agy_no_quota"]) };
    // Read only after a valid /usage answer, not in parallel. agy 1.1.11 added print
    // answers for both commands at once, so that answer proves /credits is a command
    // here too; an agy without them would take the text as a prompt for the model.
    const { credits, retry_until = null } = await readCredits(read, t, now);
    groups[0].ai_credits = credits;
    // `transient`: the collector reads again on its next run instead of after the full interval.
    // A rate-limited /credits holds back the whole source: /credits is only sent after /usage.
    return { ...base, groups, status: "ok", ...msg(["agy_live"]), transient: TRANSIENT.has(credits.reason), retry_until };
  } catch (e) {
    return { ...base, status: "error", ...msg(["agy_failed"]), last_error: failureCode(e), transient: e?.transient === true };
  }
}
