// Network poll cadence: Claude is read automatically every 15 minutes, the other
// sources every 5; a manual refresh waits only the 60-second minimum; Retry-After
// blocks both; any attempt restarts the automatic clock. Pure: no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDue, pollInterval, applyPoll, POLL_S, CLAUDE_POLL_S, MIN_FORCED_S } from "../lib/snapshot.mjs";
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
