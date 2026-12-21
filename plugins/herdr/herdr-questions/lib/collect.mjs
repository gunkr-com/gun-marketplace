// Incremental collection: read only what each tracked rollout gained since the
// last pass (bounded per pass), turn its question and reply records into store
// entries, and note which live terminal has each conversation open.
//
// Tracked rollouts: the ones a live Codex terminal has open right now, plus any
// that still hold an open or pending question. Older history is never imported.
import fs from "node:fs";
import path from "node:path";
import { parseLine, questionKey, answerHash } from "./rollout.mjs";

export const LIMITS = {
  passBytes: 24 * 1024 * 1024, // read about this much per pass, over all files
  chunk: 1024 * 1024,
  maxLine: 8 * 1024 * 1024, // a longer line (a big tool output) is skipped, never parsed
  keepClosedMs: 24 * 3600_000, // answered and dismissed entries stay listed this long, then become tombstones
  keepTombstoneMs: 180 * 24 * 3600_000, // a tombstone (key and outcome only) stops a re-read from reviving it
  pendingMs: 3 * 60_000, // a sent answer not seen in the transcript by then is failed
  forgetFileMs: 2 * 3600_000, // an untracked rollout's read position is kept this long
};

/**
 * Reads the complete lines added to `file` after `offset`. Always makes progress:
 * a pass reads at least maxLine + chunk bytes of this file when it has them, and a
 * line longer than maxLine is dropped piece by piece (`skipping` carries over to
 * the next pass until its newline). Returns {lines, offset (just past the last
 * complete or dropped line), skipping, size, ino, reset, done}.
 */
export function readNew(file, offset, budget, limits = LIMITS, skipping = false) {
  let fd;
  try { fd = fs.openSync(file, "r"); } catch (e) { return { error: e.code || "EOPEN" }; }
  try {
    const st = fs.fstatSync(fd);
    const reset = offset > st.size;
    let pos = reset ? 0 : offset;
    if (reset) skipping = false;
    const lines = [];
    const cap = Math.max(budget, limits.maxLine + limits.chunk);
    let carry = Buffer.alloc(0), read = 0;
    while (pos + carry.length < st.size && read < cap) {
      const want = Math.min(limits.chunk, st.size - pos - carry.length, cap - read);
      const buf = Buffer.alloc(want);
      const n = fs.readSync(fd, buf, 0, want, pos + carry.length);
      if (n <= 0) break;
      read += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, start)) {
        if (!skipping) lines.push(data.toString("utf8", start, i));
        skipping = false;
        start = i + 1;
      }
      pos += start;
      carry = data.subarray(start);
      if (skipping || carry.length > limits.maxLine) { pos += carry.length; carry = Buffer.alloc(0); skipping = true; }
    }
    return { lines, offset: pos, skipping, size: st.size, ino: st.ino, reset, done: pos + carry.length >= st.size, read };
  } finally { fs.closeSync(fd); }
}

function applyEvent(state, file, ev, info) {
  const f = state.files[file];
  if (ev.kind === "meta") {
    if (!f.thread_id) Object.assign(f, { thread_id: ev.thread_id, cwd: ev.cwd, originator: ev.originator, source: ev.source, thread_source: ev.thread_source });
    return;
  }
  if (ev.kind === "tokens") { f.context = Math.round(ev.percent * 10) / 10; f.context_at = ev.at; return; }
  if (ev.kind === "questions") {
    for (const q of ev.questions) {
      const key = questionKey(ev.item_id, q.index);
      if (state.questions[key] || state.closed?.[key]) continue;
      state.questions[key] = {
        key, item_id: ev.item_id, index: q.index, count: ev.questions.length,
        title: q.title, options: q.options,
        thread_id: ev.thread_id ?? f.thread_id ?? null, rollout: file, cwd: f.cwd ?? null,
        asked_at: ev.at ?? Date.now(), status: "open", delivery: null,
      };
      info.added++;
    }
    return;
  }
  if (ev.kind === "reply") {
    for (const r of ev.replies) {
      const q = state.questions[r.key];
      if (!q || r.question !== q.title) continue; // the id and the question text must both match
      const d = q.delivery;
      const mine = Boolean(d?.salt && d.hash && answerHash(d.salt, r.answer) === d.hash && (ev.at ?? Infinity) >= d.sent_at - 2000);
      if (q.rollout !== file) {
        // Our answer turned up in another conversation: it went astray.
        if (mine && (d.state === "pending" || d.state === "uncertain")) Object.assign(d, { state: "astray", at: ev.at ?? Date.now() });
        continue;
      }
      if (q.status === "answered") continue;
      q.status = "answered";
      q.answered_at = ev.at ?? Date.now();
      const ours = mine && (d.state === "pending" || d.state === "uncertain" || d.state === "failed");
      q.answered_by = ours ? "herdr" : "native";
      if (ours) { Object.assign(d, { state: "delivered", at: q.answered_at }); delete d.salt; delete d.hash; }
      else if (d && (d.state === "pending" || d.state === "uncertain")) Object.assign(d, { state: "superseded", at: q.answered_at });
      info.answered++;
    }
  }
}

/** One read pass over `file` into `state`. Returns bytes read. */
export function tailFile(state, file, budget, info, limits = LIMITS) {
  const f = state.files[file] ?? (state.files[file] = { offset: 0 });
  let st;
  try { st = fs.statSync(file); } catch { f.missing = true; return 0; }
  f.missing = false;
  if (f.ino != null && f.ino !== st.ino) { f.offset = 0; f.thread_id = null; f.skipping = false; }
  if (st.size === f.size && st.mtimeMs === f.mtime && f.offset >= st.size) return 0;
  const r = readNew(file, f.offset ?? 0, budget, limits, Boolean(f.skipping));
  if (r.error) return 0;
  for (const line of r.lines) {
    const ev = parseLine(line);
    if (ev) applyEvent(state, file, ev, info);
  }
  Object.assign(f, { offset: r.offset, skipping: r.skipping, size: r.size, ino: r.ino, mtime: st.mtimeMs, complete: r.done });
  return r.read;
}

/**
 * Keeps the store small without losing anything the person still has to see:
 * open questions stay until answered or dismissed, however old. An answered or
 * dismissed entry stays listed for a day, then shrinks to a tombstone (key and
 * outcome), so reading its rollout again never brings it back.
 */
export function prune(state, now = Date.now(), limits = LIMITS) {
  state.closed ??= {};
  for (const [k, q] of Object.entries(state.questions)) {
    if (q.status === "open" || q.delivery?.state === "pending" || q.delivery?.state === "uncertain") continue;
    const closedAt = q.answered_at ?? q.dismissed_at ?? q.asked_at;
    if (now - closedAt > limits.keepClosedMs) {
      state.closed[k] = { status: q.status, at: closedAt };
      delete state.questions[k];
    }
  }
  for (const [k, c] of Object.entries(state.closed)) if (now - c.at > limits.keepTombstoneMs) delete state.closed[k];
  const needed = new Set(Object.values(state.questions).map((q) => q.rollout));
  for (const [file, f] of Object.entries(state.files)) {
    if (needed.has(file) || f.open) continue;
    if (!f.seen_at || now - f.seen_at > limits.forgetFileMs) delete state.files[file];
  }
}

/** A send the transcript has not confirmed in time becomes "uncertain": it may still
 *  arrive (Codex can hold input), so it is never sent again without the person. */
export function expirePending(state, now = Date.now(), limits = LIMITS) {
  for (const q of Object.values(state.questions)) {
    const d = q.delivery;
    if (d?.state === "pending" && now - d.sent_at > limits.pendingMs) Object.assign(d, { state: "uncertain", reason: "not_seen", at: now });
  }
}

/**
 * One collection pass. `found` is discover()'s answer. Mutates `state`.
 * Returns {added, answered, read, ok}.
 */
export function collect(state, found, { now = Date.now(), limits = LIMITS, sessionsRoot = null } = {}) {
  const info = { added: 0, answered: 0, read: 0, ok: found.ok };
  const openBy = new Map();
  let root = sessionsRoot && path.resolve(sessionsRoot);
  if (root && process.platform === "win32") {
    try { root = fs.realpathSync.native(root); } catch {}
  }
  if (found.ok) {
    for (const t of found.terminals) for (const r of t.rollouts) {
      if (root) {
        let candidate = path.resolve(r);
        if (process.platform === "win32") {
          try { candidate = fs.realpathSync.native(candidate); } catch { continue; }
        }
        const relative = path.relative(root, candidate);
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      }
      if (!openBy.has(r)) openBy.set(r, []);
      openBy.get(r).push(t.terminal);
    }
    for (const [file, f] of Object.entries(state.files)) f.open = openBy.has(file);
  }
  const wanted = new Set(openBy.keys());
  for (const q of Object.values(state.questions)) if (q.status === "open" || ["pending", "uncertain"].includes(q.delivery?.state)) wanted.add(q.rollout);
  // A file that was open recently is drained to EOF after its session closes, so
  // a question written just before the exit is not lost; it is watched while it
  // keeps changing, until forgetFileMs after it was last seen open.
  for (const [file, f] of Object.entries(state.files)) if (!openBy.has(file) && f.seen_at && now - f.seen_at < limits.forgetFileMs) wanted.add(file);
  // Open conversations first, most recently written first: a new question is
  // there, and a large backlog elsewhere must not hold it up.
  const mt = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const files = [...wanted].map((f) => [f, openBy.has(f), mt(f)]).sort((a, b) => Number(b[1]) - Number(a[1]) || b[2] - a[2]).map((x) => x[0]);
  for (const file of files) {
    const budget = limits.passBytes - info.read;
    if (budget <= 0) break;
    info.read += tailFile(state, file, budget, info, limits);
    const f = state.files[file];
    if (f) { if (openBy.has(file)) f.seen_at = now; f.terminals = openBy.get(file) ?? []; }
  }
  expirePending(state, now, limits);
  prune(state, now, limits);
  return info;
}
