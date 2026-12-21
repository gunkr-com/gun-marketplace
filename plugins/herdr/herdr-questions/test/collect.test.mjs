// Incremental collection into the store: questions, native and own replies,
// bounded reads, long lines, tombstones, expiry. Real files in a temp folder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collect, tailFile, readNew, prune, expirePending, LIMITS } from "../lib/collect.mjs";
import { emptyState } from "../lib/store.mjs";
import { formatReply, answerHash } from "../lib/rollout.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-collect-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = () => path.join(dir, `rollout-2026-12-18T00-00-0${n++}-x.jsonl`);
const line = (o) => JSON.stringify(o) + "\n";
const meta = (id) => line({ timestamp: "2026-12-19T04:00:00.000Z", type: "session_meta", payload: { id, cwd: "/work/p", originator: "codex-tui" } });
const T0 = Date.now() - 60_000;
const asked = (item, titles, ms = T0) => line({ timestamp: "2026-12-19T04:00:01.000Z", type: "event_msg", payload: { type: "item_completed", thread_id: "t", item: { type: "AgentMessage", id: item, questions: titles.map((t) => ({ title: t, options: ["a", "b"] })) }, completed_at_ms: ms } });
const replied = (text, ms = Date.now()) => line({ timestamp: "2026-12-19T04:00:02.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u", content: [{ type: "text", text }] }, completed_at_ms: ms } });
const tokens = (used) => line({ timestamp: "2026-12-19T04:00:03.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: used }, model_context_window: 828400 } } });
const found = (terms) => ({ ok: true, terminals: terms });
const term = (t, rollouts) => ({ terminal: t, pid: 100, status: "working", where: "p / 1", rollouts });

test("Windows collector accepts a canonical rollout path under a profile path alias", { skip: process.platform !== "win32" }, () => {
  const f = file();
  fs.writeFileSync(f, meta("th") + asked("call_canonical", ["Question"]));
  const canonical = fs.realpathSync.native(f);
  const s = emptyState();
  const info = collect(s, found([term("t1", [canonical])]), { sessionsRoot: dir.toUpperCase() });
  assert.equal(info.added, 1);
  assert.equal(s.questions["call_canonical#0"].rollout, canonical);
});

test("open rollouts are read; questions, context and a native reply are recorded", () => {
  const f = file();
  fs.writeFileSync(f, meta("th1") + asked("call_1", ["Q one", "Q two"]) + tokens(110582));
  const s = emptyState();
  const info = collect(s, found([term("t1", [f])]));
  assert.equal(info.added, 2);
  assert.equal(s.questions["call_1#0"].thread_id, "t");
  assert.equal(s.questions["call_1#1"].title, "Q two");
  assert.equal(Math.round(s.files[f].context), 12);
  fs.appendFileSync(f, replied(formatReply({ item_id: "call_1", index: 0, title: "Q one" }, "a")));
  collect(s, found([term("t1", [f])]));
  assert.equal(s.questions["call_1#0"].status, "answered");
  assert.equal(s.questions["call_1#0"].answered_by, "native");
  assert.equal(s.questions["call_1#1"].status, "open");
});

test("a reply whose question text differs is ignored", () => {
  const f = file();
  fs.writeFileSync(f, meta("th") + asked("call_2", ["Real title"]) + replied(formatReply({ item_id: "call_2", index: 0, title: "Other title" }, "a")));
  const s = emptyState();
  collect(s, found([term("t1", [f])]));
  assert.equal(s.questions["call_2#0"].status, "open");
});

test("our own answer is recognised by its salted digest; a different native answer supersedes it", () => {
  const f = file();
  fs.writeFileSync(f, meta("th") + asked("call_3", ["Q"]) + asked("call_4", ["R"]));
  const s = emptyState();
  collect(s, found([term("t1", [f])]));
  s.questions["call_3#0"].delivery = { state: "pending", sent_at: T0 + 1000, salt: "s", hash: answerHash("s", "mine") };
  s.questions["call_4#0"].delivery = { state: "pending", sent_at: T0 + 1000, salt: "s", hash: answerHash("s", "mine") };
  fs.appendFileSync(f, replied(formatReply({ item_id: "call_3", index: 0, title: "Q" }, "mine")) + replied(formatReply({ item_id: "call_4", index: 0, title: "R" }, "typed in the session")));
  collect(s, found([term("t1", [f])]));
  assert.equal(s.questions["call_3#0"].answered_by, "herdr");
  assert.equal(s.questions["call_3#0"].delivery.state, "delivered");
  assert.equal(s.questions["call_3#0"].delivery.salt, undefined, "digest dropped once delivered");
  assert.equal(s.questions["call_4#0"].answered_by, "native");
  assert.equal(s.questions["call_4#0"].delivery.state, "superseded");
});

test("our answer seen in another conversation is marked astray, not delivered", () => {
  const a = file(), b = file();
  fs.writeFileSync(a, meta("A") + asked("call_5", ["Q"]));
  fs.writeFileSync(b, meta("B"));
  const s = emptyState();
  collect(s, found([term("t1", [a, b])]));
  s.questions["call_5#0"].delivery = { state: "pending", sent_at: T0 + 1000, salt: "s", hash: answerHash("s", "x") };
  fs.appendFileSync(b, replied(formatReply({ item_id: "call_5", index: 0, title: "Q" }, "x")));
  collect(s, found([term("t1", [a, b])]));
  assert.equal(s.questions["call_5#0"].status, "open");
  assert.equal(s.questions["call_5#0"].delivery.state, "astray");
});

test("rollouts no live terminal has open are not imported", () => {
  const f = file();
  fs.writeFileSync(f, meta("old") + asked("call_6", ["Old"]));
  const s = emptyState();
  collect(s, found([]));
  assert.equal(Object.keys(s.questions).length, 0);
});

test("a closed session's open question stays, and its file keeps being watched", () => {
  const f = file();
  fs.writeFileSync(f, meta("x") + asked("call_7", ["Q"]));
  const s = emptyState();
  collect(s, found([term("t1", [f])]));
  collect(s, found([]), { now: Date.now() + 400 * 24 * 3600_000 });
  assert.equal(s.questions["call_7#0"].status, "open", "open questions are never dropped for age");
  fs.appendFileSync(f, replied(formatReply({ item_id: "call_7", index: 0, title: "Q" }, "later")));
  collect(s, found([]));
  assert.equal(s.questions["call_7#0"].status, "answered", "a resumed session's reply still resolves it");
});

test("answered and dismissed entries become tombstones and are not revived by a re-read", () => {
  const f = file();
  fs.writeFileSync(f, meta("x") + asked("call_8", ["Q", "R"]));
  const s = emptyState();
  collect(s, found([term("t1", [f])]));
  Object.assign(s.questions["call_8#0"], { status: "dismissed", dismissed_at: Date.now() - 2 * 86_400_000 });
  Object.assign(s.questions["call_8#1"], { status: "answered", answered_at: Date.now() - 2 * 86_400_000 });
  prune(s, Date.now());
  assert.deepEqual(Object.keys(s.questions), []);
  assert.equal(s.closed["call_8#0"].status, "dismissed");
  delete s.files[f]; // the read position was forgotten
  collect(s, found([term("t1", [f])]));
  assert.deepEqual(Object.keys(s.questions), [], "tombstones stop the full re-read from bringing them back");
});

test("an unconfirmed send turns uncertain, never failed, so it is not retried blindly", () => {
  const s = emptyState();
  s.questions.k = { key: "k", status: "open", rollout: "/x", asked_at: 0, delivery: { state: "pending", sent_at: 0 } };
  expirePending(s, LIMITS.pendingMs + 1);
  assert.equal(s.questions.k.delivery.state, "uncertain");
});

test("reads are incremental and only complete lines are parsed", () => {
  const f = file();
  const q = asked("call_9", ["Q"]);
  fs.writeFileSync(f, meta("x") + q.slice(0, 40));
  const s = emptyState();
  collect(s, found([term("t1", [f])]));
  assert.equal(Object.keys(s.questions).length, 0);
  const off = s.files[f].offset;
  fs.appendFileSync(f, q.slice(40));
  collect(s, found([term("t1", [f])]));
  assert.ok(s.questions["call_9#0"]);
  assert.ok(s.files[f].offset > off);
});

test("a line longer than maxLine is skipped across passes and reading always advances", () => {
  const f = file();
  const limits = { ...LIMITS, maxLine: 1000, chunk: 256, passBytes: 300 };
  fs.writeFileSync(f, meta("x") + "{" + "x".repeat(5000) + "}\n" + asked("call_10", ["After the long line"]));
  const s = emptyState();
  let passes = 0;
  while (!s.questions["call_10#0"] && passes < 50) { tailFile(s, f, limits.passBytes, { added: 0, answered: 0 }, limits); passes++; }
  assert.ok(s.questions["call_10#0"], `found after ${passes} passes`);
  assert.equal(s.files[f].skipping, false);
});

test("readNew resets when the file shrank and reports EOF", () => {
  const f = file();
  fs.writeFileSync(f, "a\nb\n");
  let r = readNew(f, 100, 1000);
  assert.equal(r.reset, true);
  assert.deepEqual(r.lines, ["a", "b"]);
  assert.equal(r.done, true);
  r = readNew(f, 2, 1000);
  assert.deepEqual(r.lines, ["b"]);
});

test("a question written just before the session exits is still collected", () => {
  const f = file();
  fs.writeFileSync(f, meta("x"));
  const s = emptyState();
  collect(s, found([term("t1", [f])]));
  assert.deepEqual(Object.keys(s.questions), []);
  fs.appendFileSync(f, asked("call_last", ["Asked at the end"]));
  collect(s, found([])); // the terminal is gone by the next poll
  assert.equal(s.questions["call_last#0"]?.status, "open");
});
