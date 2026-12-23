// Network poll cadence: Claude is read automatically every 15 minutes, the other
// sources every 5; a manual refresh waits only the 60-second minimum; Retry-After
// blocks both; any attempt restarts the automatic clock. Pure: no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDue, pollInterval, applyPoll, snapshotCommand, POLL_S, CLAUDE_POLL_S, MIN_FORCED_S, TRANSIENT_RETRY_S, TRANSIENT_RETRIES } from "../lib/snapshot.mjs";
import { strings } from "../mod/shared/i18n.js";

const T = 1_000_000;
const ok = { status: "ok", method: "oauth-api", groups: [{ key: "k", observed_at: T, windows: [] }] };
const limited = { status: "error", method: "oauth-api", groups: [], last_error: "http 429", retry_until: T + 600 };

test("poll: Claude 15 min, other sources 5 min", () => {
  assert.equal(POLL_S, 300);
  assert.equal(CLAUDE_POLL_S, 900);
  assert.equal(pollInterval("claude"), 900);
  for (const n of ["codex", "agy", "ollama"]) assert.equal(pollInterval(n), 300);
});

test("poll: automatic cadence per source", () => {
  const src = applyPoll(null, ok, T);
  for (const n of ["codex", "agy", "ollama"]) {
    assert.equal(isDue(n, src, "due", T + 299), false);
    assert.equal(isDue(n, src, "due", T + 300), true);
  }
  assert.equal(isDue("claude", src, "due", T + 300), false);
  assert.equal(isDue("claude", src, "due", T + 899), false);
  assert.equal(isDue("claude", src, "due", T + 900), true);
  // Never polled: due at once.
  assert.equal(isDue("claude", undefined, "due", T), true);
  // Snapshot-only mode never reads the network.
  assert.equal(isDue("claude", src, "none", T + 9999), false);
});

test("poll: manual refresh below 15 min, still 60 s minimum, every source", () => {
  const src = applyPoll(null, ok, T);
  for (const n of ["claude", "codex", "agy", "ollama"]) {
    assert.equal(isDue(n, src, "refresh", T + MIN_FORCED_S - 1), false);
    assert.equal(isDue(n, src, "refresh", T + MIN_FORCED_S), true);
  }
  assert.equal(isDue("claude", src, "refresh", T + 120), true);
  assert.equal(isDue("claude", src, "due", T + 120), false);
});

test("poll: Retry-After blocks manual and automatic reads", () => {
  for (const n of ["claude", "codex"]) {
    const src = applyPoll(applyPoll(null, ok, T - 10_000), limited, T);
    assert.equal(src.retry_until, T + 600);
    assert.equal(isDue(n, src, "refresh", T + 599), false);
    assert.equal(isDue(n, src, "due", T + 599), false);
    assert.equal(isDue(n, src, "refresh", T + 600), true);
  }
  // After Retry-After passes, Claude's automatic read still waits its own 15 minutes.
  const src = applyPoll(null, limited, T);
  assert.equal(isDue("claude", src, "due", T + 600), false);
  assert.equal(isDue("claude", src, "due", T + 900), true);
  assert.equal(isDue("codex", src, "due", T + 600), true);
});

test("poll: a manual attempt restarts the automatic clock", () => {
  const auto = applyPoll(null, ok, T);
  const manualAt = T + 600; // manual refresh 10 minutes after the last automatic read
  assert.equal(isDue("claude", auto, "refresh", manualAt), true);
  const after = applyPoll(auto, ok, manualAt);
  assert.equal(after.fetched_at, manualAt);
  // The old schedule (T + 900) no longer applies; next automatic read is manualAt + 900.
  assert.equal(isDue("claude", after, "due", T + 900), false);
  assert.equal(isDue("claude", after, "due", manualAt + 899), false);
  assert.equal(isDue("claude", after, "due", manualAt + 900), true);
  // A failed manual attempt also counts.
  const failed = applyPoll(auto, { status: "error", method: "oauth-api", groups: [], last_error: "http 500" }, manualAt);
  assert.equal(isDue("claude", failed, "due", manualAt + 899), false);
  assert.equal(isDue("claude", failed, "due", manualAt + 900), true);
  // And the next manual one still waits only 60 s.
  assert.equal(isDue("claude", after, "refresh", manualAt + 60), true);
});

test("poll: detail header names Claude's cadence; old snapshots keep one cadence", () => {
  const en = strings("en"), ko = strings("ko");
  assert.equal(en.updated("10:00", "now", 5, 15), "Updated 10:00 (now) · network check every 5 min (Claude every 15 min)");
  assert.equal(ko.updated("10:00", "방금", 5, 15), "업데이트 10:00 (방금) · 네트워크 조회 5분 간격 (Claude 15분)");
  assert.equal(en.updated("10:00", "now", 5, null), "Updated 10:00 (now) · network check every 5 min");
  assert.equal(ko.updated("10:00", "방금", 5), "업데이트 10:00 (방금) · 네트워크 조회 5분 간격");
  assert.equal(en.updated("10:00", "now", 5, 5), "Updated 10:00 (now) · network check every 5 min");
});

// ---- Temporary failures --------------------------------------------------------
const temporary = { status: "error", method: "quota-api", groups: [], last_error: "quota_deadline_exceeded", transient: true };

test("poll: a temporary failure is read again on the next 60-second run, a few times only", () => {
  assert.equal(TRANSIENT_RETRIES, 2);
  // Herdr runs the collector every 60 s; a failed read can take 40 s of that.
  assert.ok(TRANSIENT_RETRY_S <= 60 - 40);
  let src = applyPoll(applyPoll(null, ok, T - 300), temporary, T);
  assert.equal(src.transient, 1);
  assert.equal(src.failures, 1);
  assert.equal(isDue("agy", src, "due", T + TRANSIENT_RETRY_S - 1), false);
  assert.equal(isDue("agy", src, "due", T + 20), true, "the run 60 s after a 40 s failure started");
  src = applyPoll(src, temporary, T + 60);
  assert.equal(isDue("agy", src, "due", T + 60 + 20), true);
  // The third failure in a row goes back to the 5-minute interval.
  src = applyPoll(src, temporary, T + 120);
  assert.equal(src.transient, 3);
  assert.equal(src.failures, 3);
  assert.equal(isDue("agy", src, "due", T + 120 + 299), false);
  assert.equal(isDue("agy", src, "due", T + 120 + 300), true);
  // An answer ends it.
  src = applyPoll(src, ok, T + 420);
  assert.equal(src.transient, 0);
  assert.equal(src.failures, 0);
  assert.equal(isDue("agy", src, "due", T + 420 + 299), false);
});

test("poll: a manual refresh keeps its 60-second minimum after a temporary failure", () => {
  const src = applyPoll(applyPoll(null, ok, T - 300), temporary, T);
  assert.equal(isDue("agy", src, "refresh", T + 20), false);
  assert.equal(isDue("agy", src, "refresh", T + MIN_FORCED_S - 1), false);
  assert.equal(isDue("agy", src, "refresh", T + MIN_FORCED_S), true);
  assert.equal(isDue("agy", src, "none", T + 999), false);
});

test("poll: other failures and state from older versions keep the full interval", () => {
  const plain = applyPoll(null, { status: "error", method: "quota-api", groups: [], last_error: "login_required" }, T);
  assert.equal(plain.transient, 0);
  assert.equal(isDue("agy", plain, "due", T + 299), false);
  // 0.1.9 state has neither counter.
  const old = { fetched_at: T, status: "error", method: "quota-api", last_error: "quota_command_failed", retry_until: null, last_good: null };
  assert.equal(isDue("agy", old, "due", T + 299), false);
  assert.equal(isDue("agy", old, "due", T + 300), true);
  assert.equal(applyPoll(old, temporary, T + 300).failures, 1);
});

test("poll: an answer whose credit read failed for now is also read again soon, a few times only", () => {
  const partial = { ...ok, transient: true };
  let src = applyPoll(null, partial, T);
  assert.equal(src.status, "ok");
  assert.equal(src.failures, 0);
  assert.equal(isDue("agy", src, "due", T + 20), true);
  src = applyPoll(applyPoll(src, partial, T + 60), partial, T + 120);
  assert.equal(src.transient, 3);
  assert.equal(isDue("agy", src, "due", T + 120 + 299), false);
  // A rate-limited credit read: the answer is kept and nothing is sent before its wait is over.
  const limited = applyPoll(null, { ...ok, retry_until: T + 900 }, T);
  assert.equal(limited.status, "ok");
  assert.equal(isDue("agy", limited, "due", T + 899), false);
  assert.equal(isDue("agy", limited, "refresh", T + 899), false);
  assert.equal(isDue("agy", limited, "refresh", T + 900), true);
});

test("a run that is still going after the wait is reported as busy, not answered with the older file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-usage-lock-"));
  const before = process.env.HERDR_USAGE_HOME;
  process.env.HERDR_USAGE_HOME = home;
  try {
    const lock = path.join(home, "state", "collector.lock");
    fs.mkdirSync(lock, { recursive: true });
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    const older = { schema: 1, generated_at: 1, sources: { agy: { status: "ok" } }, contexts: [], local: {} };
    fs.writeFileSync(path.join(home, "cache", "snapshot.json"), JSON.stringify(older));
    const started = Date.now();
    const busy = await snapshotCommand("cached", { waitMs: 300, stepMs: 50 });
    assert.equal(busy.busy, true);
    assert.deepEqual(busy.sources, {});
    assert.ok(Date.now() - started >= 250, "it waited for the running one first");
    // The running one finishes during the wait: its snapshot is the answer.
    setTimeout(() => fs.rmSync(lock, { recursive: true, force: true }), 100);
    const done = await snapshotCommand("cached", { waitMs: 5000, stepMs: 50 });
    assert.deepEqual(done, older);
  } finally {
    if (before === undefined) delete process.env.HERDR_USAGE_HOME; else process.env.HERDR_USAGE_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
