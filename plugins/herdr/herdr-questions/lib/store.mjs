// The question store: one JSON file, written atomically (beside it, then renamed)
// and only while holding a lock folder, so the badge's collector and an answer
// sent from the detail dialog never overwrite each other. Owner-only (0600/0700).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCHEMA = 1;

export function homeDir(env = process.env) {
  if (env.HERDR_QUESTIONS_HOME) return env.HERDR_QUESTIONS_HOME;
  const app = env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
  return path.join(app, "questions");
}

export const statePaths = (home) => ({ home, state: path.join(home, "state"), file: path.join(home, "state", "questions.json"), lock: path.join(home, "state", "questions.lock") });

export const emptyState = () => ({ schema: SCHEMA, files: {}, questions: {}, closed: {}, updated_at: null });

export function readState(file) {
  let s;
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return emptyState(); }
  try { s = JSON.parse(text); } catch {
    // Never silently start over on top of a damaged store: keep it for a look.
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    return emptyState();
  }
  if (!s || s.schema !== SCHEMA || typeof s.files !== "object" || typeof s.questions !== "object") return emptyState();
  if (!s.closed || typeof s.closed !== "object") s.closed = {};
  return s;
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

const readOwner = (lock) => { try { return JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")); } catch { return null; } };

/** The lock is a folder holding owner.json {pid, token, at}. It is taken over only
 *  when its owner process is gone: a live owner is waited for, never displaced. */
function lockIsStale(lock) {
  const owner = readOwner(lock);
  let age = 0;
  try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { return false; }
  if (!owner) return age > 10_000; // created but never labelled: its maker died in between
  return !alive(owner.pid);
}

/**
 * Runs fn(state) while holding the lock and writes what it returns (or the
 * mutated state when it returns undefined; nothing when it returns null).
 * Keep fn short: no processes inside. Throws {code:"EBUSY"} when the lock stays held.
 */
export function withState(P, fn, { waitMs = 10_000, write = true } = {}) {
  fs.mkdirSync(P.state, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(P.state, 0o700); } catch {}
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(P.lock);
      fs.writeFileSync(path.join(P.lock, "owner.json"), JSON.stringify({ pid: process.pid, token, at: Date.now() }), { mode: 0o600 });
      break;
    } catch (e) {
      // Windows can report EPERM while another writer's lock directory is
      // being removed. Retry creation within the same bounded wait.
      if (process.platform === "win32" && e.syscall === "mkdir" && ["EPERM", "EACCES"].includes(e.code) && Date.now() <= deadline) {
        sleep(30);
        continue;
      }
      if (e.code !== "EEXIST") throw e;
      if (lockIsStale(P.lock)) {
        // Move it aside first, then make sure what moved is the dead one: if a
        // live process took the lock in between, put it back.
        const before = readOwner(P.lock);
        const aside = `${P.lock}.stale-${token}`;
        try { fs.renameSync(P.lock, aside); } catch { continue; }
        const moved = readOwner(aside);
        if (moved && (!before || moved.token !== before.token) && alive(moved.pid)) {
          try { fs.renameSync(aside, P.lock); } catch {}
        } else fs.rmSync(aside, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) { const err = new Error("the question store is busy"); err.code = "EBUSY"; throw err; }
      sleep(30);
    }
  }
  try {
    const state = readState(P.file);
    const out = fn(state);
    const next = out === undefined ? state : out;
    if (write && next) {
      if (readOwner(P.lock)?.token !== token) { const err = new Error("lost the question store lock"); err.code = "EBUSY"; throw err; }
      next.updated_at = Date.now();
      writeState(P.file, next);
    }
    return next ?? state;
  } finally {
    // Release only our own lock.
    try {
      const owner = JSON.parse(fs.readFileSync(path.join(P.lock, "owner.json"), "utf8"));
      if (owner.token === token) fs.rmSync(P.lock, { recursive: true, force: true });
    } catch {}
  }
}
