// Answering a question in the Codex session that asked it. The answer is typed
// into that terminal as the exact user message the TUI sends for a native answer.
// Every check that can refuse runs first, and again from fresh evidence right
// before typing:
//   - the conversation's transcript has been read to its end (nothing unread
//     could already answer the question or show a /clear),
//   - the question is still open there,
//   - the conversation is open in exactly one live Codex terminal (by open file),
//   - that terminal is not waiting on a dialog (hc refuses "blocked" anyway),
//   - its screen shows that conversation (footer context use matches the rollout),
//   - its composer shows only the TUI's placeholder (no draft of the person's).
// Delivery states: pending (typed, waiting for the transcript), delivered (our
// answer is in that conversation's transcript), uncertain (it may have been typed
// but was not seen: never sent again without the person), failed (surely not typed),
// superseded (answered in the session first), astray (seen in another conversation).
// The answer itself is never written to disk; a salted digest tells ours apart.
import fs from "node:fs";
import { formatReply, composerState, footerPercent, answerHash, newSalt } from "./rollout.mjs";
import { discover, runHc } from "./discover.mjs";
import { collect, tailFile, LIMITS } from "./collect.mjs";
import { withState } from "./store.mjs";

export const MAX_ANSWER = 4000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const refuse = (code, extra = {}) => ({ ok: false, code, ...extra });

/** Where a question's conversation is now: {state, terminal?, pid?, status?}.
 *  `mtimeOf(file)` gives a rollout's last write; pass a live stat before sending. */
export function locate(q, found, files, mtimeOf = (f) => files[f]?.mtime) {
  if (!found.ok) return { state: "unknown" };
  const hits = found.terminals.filter((t) => t.rollouts.includes(q.rollout));
  if (!hits.length) return { state: "offline" };
  if (hits.length > 1) return { state: "ambiguous", reason: "several_terminals" };
  const t = hits[0];
  const meta = files[q.rollout]?.thread_id;
  if (q.thread_id && meta && meta !== q.thread_id) return { state: "ambiguous", reason: "thread_mismatch" };
  if (t.rollouts.length > 1) {
    if (t.strictRolloutAmbiguity) return { state: "ambiguous", reason: "several_conversations", terminal: t.terminal };
    // Another conversation is open in the same process (after /clear or a hand-off):
    // ours must be the one written last, and the other must have been quiet since the question.
    const mine = mtimeOf(q.rollout) ?? 0;
    const others = t.rollouts.filter((r) => r !== q.rollout).map((r) => mtimeOf(r) ?? Infinity);
    if (!others.every((m) => m < mine && m < q.asked_at)) return { state: "ambiguous", reason: "several_conversations", terminal: t.terminal };
  }
  return { state: "live", terminal: t.terminal, pid: t.pid, status: t.status };
}

/** The screen checks, pure: {ok} or a refusal. `context` is the rollout's last context use (%). */
export function checkScreen(screen, context) {
  const c = composerState(screen);
  if (!c.found) return refuse("composer_not_visible");
  if (!c.empty) return refuse("draft");
  const shown = footerPercent(screen);
  if (shown == null || context == null) return refuse("identity_unconfirmed");
  // 0% is what a fresh chat shows: never take it as the conversation that asked.
  if (shown === 0) return refuse("identity_unconfirmed");
  // A fresh chat (after /clear or a hand-off) shows 0%: only a conversation that
  // has used at least 1% can be told apart from one.
  if (context < 1) return refuse("identity_unconfirmed");
  if (Math.abs(shown - context) > 1.5) return refuse("different_conversation", { shown, expected: Math.round(context) });
  return { ok: true };
}

function liveChecks(hc, target, pid, context, env) {
  const g = runHc(hc, ["get", "--json", target], { env, timeout: 8000 });
  if (!g.ok || !g.json || g.json.state !== "live" || g.json.foreground?.pid !== pid) return refuse("offline");
  const status = typeof g.json.status === "string" ? g.json.status : g.json.status?.state;
  if (status === "blocked") return refuse("blocked");
  const r = runHc(hc, ["read", "--json", target], { env, timeout: 8000 });
  if (!r.ok || typeof r.json?.text !== "string") return refuse("composer_not_visible");
  const s = checkScreen(r.json.text, context);
  return s.ok ? { ok: true, status } : s;
}

/** True when the store has read `file` to its current end (same file, no backlog). */
function caughtUp(f, file) {
  if (!f || f.skipping) return false;
  try { const st = fs.statSync(file); return st.ino === f.ino && st.size === f.offset; } catch { return false; }
}

/** Fresh evidence for one question: discover (no lock held), then read under the lock. */
function look({ P, hc, env, key, sessionsRoot, full }) {
  const found = discover({ hc, env });
  let q = null, loc = null, context = null, current = false;
  withState(P, (state) => {
    if (full) collect(state, found, { sessionsRoot });
    const pre = state.questions[key];
    if (pre) {
      // Catch the question's own transcript up to its end, a few passes if needed.
      for (let i = 0; i < 4 && !caughtUp(state.files[pre.rollout], pre.rollout); i++) tailFile(state, pre.rollout, LIMITS.passBytes, { added: 0, answered: 0 });
      current = caughtUp(state.files[pre.rollout], pre.rollout);
    }
    q = state.questions[key] ?? null;
    const liveMtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return undefined; } };
    if (q) { loc = locate(q, found, state.files, liveMtime); context = state.files[q.rollout]?.context ?? null; }
  });
  return { q, loc, context, current };
}

/**
 * Sends `text` as the answer to question `key`. Returns {ok, code}.
 * `afterCheck`: the person has looked at the session after an uncertain send and
 * asks to send again; without it an uncertain send blocks a new one.
 */
export function answer({ P, hc, key, text, env = process.env, confirmMs = 12_000, sessionsRoot = null, afterCheck = false }) {
  if (typeof text !== "string" || !text.trim() || text.length > MAX_ANSWER || text.includes("\u0000")) return refuse("invalid_answer");
  if (!hc) return refuse("unknown");
  const busy = (e) => refuse(e?.code === "EBUSY" ? "busy" : "unknown");

  let a;
  try { a = look({ P, hc, env, key, sessionsRoot, full: true }); } catch (e) { return busy(e); }
  const { q, loc } = a;
  if (!q) return refuse("not_found");
  if (q.status !== "open") return refuse("not_open", { status: q.status });
  const d = q.delivery;
  if (d?.state === "pending") return refuse("already_sending");
  if ((d?.state === "uncertain" || d?.state === "astray") && !afterCheck) return refuse("uncertain");
  if (!a.current) return refuse("catching_up");
  if (loc.state !== "live") return refuse(loc.state, loc.reason ? { reason: loc.reason } : {});
  const first = liveChecks(hc, loc.terminal, loc.pid, a.context, env);
  if (!first.ok) return first;

  // Claim the send under the lock: a second click (or another dialog) cannot send twice.
  const sentAt = Date.now(), salt = newSalt();
  let claimed = false;
  try {
    withState(P, (state) => {
      const cur = state.questions[key];
      if (!cur || cur.status !== "open" || cur.delivery?.state === "pending") return null;
      if ((cur.delivery?.state === "uncertain" || cur.delivery?.state === "astray") && !afterCheck) return null;
      cur.delivery = { state: "pending", sent_at: sentAt, terminal: loc.terminal, salt, hash: answerHash(salt, text) };
      claimed = true;
    });
  } catch (e) { return busy(e); }
  if (!claimed) return refuse("already_sending");

  const settle = (state, reason) => { // after typing may have happened
    try { withState(P, (st) => { const cur = st.questions[key]; if (cur?.delivery?.sent_at === sentAt && cur.delivery.state === "pending") Object.assign(cur.delivery, { state, reason, at: Date.now() }); }); } catch {}
  };
  const release = (r) => { // refused before anything was typed: put back what was there
    try { withState(P, (st) => { const cur = st.questions[key]; if (cur?.delivery?.sent_at === sentAt && cur.delivery.state === "pending") cur.delivery = d ?? null; }); } catch {}
    return r;
  };

  // Again, right before typing, from fresh evidence: the conversation may have
  // changed (/clear, a hand-off, a new turn), it may have been answered in the
  // session, or the person may have started a draft.
  let b;
  try { b = look({ P, hc, env, key, sessionsRoot, full: false }); } catch (e) { return release(busy(e)); }
  if (!b.q || b.q.status !== "open") return release(refuse("not_open"));
  if (!b.current) return release(refuse("catching_up"));
  if (b.loc.state !== "live") return release(refuse(b.loc.state, b.loc.reason ? { reason: b.loc.reason } : {}));
  if (b.loc.terminal !== loc.terminal || b.loc.pid !== loc.pid) return release(refuse("ambiguous", { reason: "moved" }));
  const second = liveChecks(hc, loc.terminal, loc.pid, b.context, env);
  if (!second.ok) return release(second);

  // hc holds the send while the person is typing (its draft wait) and refuses a
  // terminal blocked on a dialog; --if refuses if the state changed. Never --force.
  const ifArgs = second.status === "idle" || second.status === "working" ? ["--if", second.status] : [];
  const s = runHc(hc, ["send", "--json", ...ifArgs, loc.terminal, formatReply(q, text)], { env, timeout: 150_000 });
  const err = s.json?.error;
  if (!s.ok || err) {
    // Only hc's own "nothing was typed" counts as surely not sent.
    if (err && /nothing was typed/i.test(`${err.hint ?? ""} ${err.message ?? ""}`)) {
      if (err.kind === "status_mismatch") return release(refuse("status_changed"));
      settle("failed", "send_failed");
      return refuse("send_failed", { detail: String(err.message ?? "").slice(0, 200) });
    }
    settle("uncertain", "send_unclear");
    return refuse("uncertain", { detail: String(err?.message ?? s.out ?? "").split("\n")[0].slice(0, 200) });
  }

  // Confirm from the transcript: only that conversation's own record counts.
  const deadline = Date.now() + confirmMs;
  for (;;) {
    let cur = null;
    try { withState(P, (st) => { tailFile(st, q.rollout, LIMITS.passBytes, { added: 0, answered: 0 }); cur = st.questions[key]; }); } catch {}
    const ds = cur?.delivery?.state;
    if (ds === "delivered") return { ok: true, code: "delivered" };
    if (ds === "superseded") return { ok: true, code: "answered_elsewhere" };
    if (ds === "astray") return refuse("other_conversation");
    if (Date.now() > deadline) return { ok: true, code: "pending" };
    sleep(400);
  }
}

export function setStatus({ P, key, to }) {
  let out = refuse("not_found");
  withState(P, (state) => {
    const q = state.questions[key];
    if (!q) return null;
    if (to === "dismissed") {
      if (q.status !== "open") { out = refuse("not_open", { status: q.status }); return null; }
      if (q.delivery?.state === "pending") { out = refuse("already_sending"); return null; }
      Object.assign(q, { status: "dismissed", dismissed_at: Date.now() });
    } else if (to === "open") {
      if (q.status !== "dismissed") { out = refuse("not_open", { status: q.status }); return null; }
      q.status = "open"; delete q.dismissed_at;
    }
    out = { ok: true, code: to };
  });
  return out;
}
