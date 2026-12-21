// Sending: every refusal, the claim against double sends, uncertain sends, and a
// full send confirmed from the transcript. hc and lsof are stand-ins driven by a
// JSON file; nothing here touches a real terminal.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answer, locate, checkScreen, setStatus } from "../lib/send.mjs";
import { statePaths, readState } from "../lib/store.mjs";
import { stubExecutable } from "./stub-executable.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-send-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const WORLD = path.join(dir, "world.json"), LOG = path.join(dir, "hc.log");

// hc stand-in: ls/get/read from the world file; send logs, then (when told to)
// appends the typed text to the rollout as a user message, like Codex does.
const HC = stubExecutable(dir, "hc", `
const fs = require("fs");
const w = JSON.parse(fs.readFileSync(${JSON.stringify(WORLD)}, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ a, env: process.env.HC_TERMINAL_ID ?? null }) + "\\n");
const t = (id) => w.terminals.find((x) => x.address === id);
if (a[0] === "ls") { console.log(JSON.stringify({ terminals: w.terminals.map((x) => ({ address: x.address, agent: "codex", state: x.state ?? "live" })) })); process.exit(0); }
if (a[0] === "get") { const x = t(a[2]); if (!x) { console.log('{"error":{"message":"no such terminal"}}'); process.exit(1); }
  console.log(JSON.stringify({ address: x.address, state: x.state ?? "live", foreground: { name: "codex", pid: x.pid, argv: ["codex"] }, labels: { where: "proj / 1" }, status: { app: "codex", state: x.status } })); process.exit(0); }
if (a[0] === "read") { const x = t(a[2]); console.log(JSON.stringify({ complete: true, how: "screen", text: x.screen })); process.exit(0); }
if (a[0] === "send") {
  const text = a[a.length - 1], b = w.send ?? "ok";
  if (b === "nothing") { console.log('{"error":{"kind":"blocked","message":"t1 is blocked","hint":"nothing was typed"}}'); process.exit(10); }
  if (b === "mismatch") { console.log('{"error":{"kind":"status_mismatch","message":"t1 is idle, not working","hint":"nothing was typed"}}'); process.exit(10); }
  if (b === "broken") { console.log("connection reset"); process.exit(3); }
  if (b === "ok" && w.append) fs.appendFileSync(w.append, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u", content: [{ type: "text", text }] }, completed_at_ms: Date.now() } }) + "\\n");
  console.log('{"started":true,"status":"working"}'); process.exit(0);
}
process.exit(2);
`);
const LSOF = stubExecutable(dir, "lsof", `
const w = JSON.parse(require("fs").readFileSync(${JSON.stringify(WORLD)}, "utf8"));
for (const t of w.terminals) { console.log("p" + t.pid); for (const r of t.rollouts) console.log("n" + r); }
`);

const env = { ...process.env, HERDR_QUESTIONS_LSOF: LSOF, HC_TERMINAL_ID: "t-self", HC_SCOPE: "scope" };
const OK_SCREEN = "• Working\n\n› Ask Codex to do anything\n\n  main · Context 12% used\n  ← for agents · ? for shortcuts";
const line = (o) => JSON.stringify(o) + "\n";
let P, rollout, n = 0;
const world = (w) => fs.writeFileSync(WORLD, JSON.stringify(w));
const sends = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.a[0] === "send") : []);
const KEY = "call_Q#0";

beforeEach(() => {
  n++;
  P = statePaths(path.join(dir, `home${n}`));
  rollout = path.join(dir, `rollout-2026-12-18T00-00-${n}-x.jsonl`);
  fs.writeFileSync(rollout,
    line({ timestamp: "2026-12-19T04:00:00.000Z", type: "session_meta", payload: { id: "thread-1", cwd: "/work/proj" } }) +
    line({ type: "event_msg", payload: { type: "item_completed", thread_id: "thread-1", item: { type: "AgentMessage", id: "call_Q", questions: [{ title: "Pick one", options: ["a", "b"] }] }, completed_at_ms: Date.now() - 60_000 } }) +
    line({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 110582 }, model_context_window: 828400 } } }));
  fs.rmSync(LOG, { force: true });
  world({ terminals: [{ address: "t1", pid: 4242, status: "working", screen: OK_SCREEN, rollouts: [rollout] }], send: "ok", append: rollout });
});

const go = (text = "b", extra = {}) => answer({ P, hc: HC, key: KEY, text, env, confirmMs: 3000, ...extra });

test("a full send: native format, no hc tags (own terminal id dropped), delivered from the transcript", () => {
  const r = go("b");
  assert.deepEqual(r, { ok: true, code: "delivered" });
  const s = sends();
  assert.equal(s.length, 1);
  assert.equal(s[0].env, null, "HC_TERMINAL_ID is removed so hc types plain text");
  assert.deepEqual(s[0].a.slice(0, 5), ["send", "--json", "--if", "working", "t1"]);
  assert.equal(s[0].a[5], '<send_user_message_question_reply>\n[{"answer":"b","question":"Pick one","questionItemId":"[\\"request_user_input_async\\",\\"call_Q\\",0]"}]\n</send_user_message_question_reply>');
  assert.ok(!s.some((c) => c.a.includes("--force")));
  const q = readState(P.file).questions[KEY];
  assert.equal(q.answered_by, "herdr");
  assert.ok(!JSON.stringify(readState(P.file)).includes('"answer":"b"'), "the answer is not stored");
  assert.deepEqual(go("a"), { ok: false, code: "not_open", status: "answered" }, "no second answer");
  assert.equal(sends().length, 1);
});

for (const [name, patch, code] of [
  ["a draft in the composer", { screen: OK_SCREEN.replace("Ask Codex to do anything", "my half-typed note") }, "draft"],
  ["a placeholder followed by draft text", { screen: OK_SCREEN.replace("› Ask Codex to do anything\n", "› Ask Codex to do anything\n  more text\n") }, "draft"],
  ["a menu instead of the composer", { screen: "  Native path\n  › 1. mars\n  enter submit" }, "composer_not_visible"],
  ["a fresh chat showing 0%", { screen: OK_SCREEN.replace("12%", "0%") }, "identity_unconfirmed"],
  ["another conversation's context use", { screen: OK_SCREEN.replace("12%", "30%") }, "different_conversation"],
  ["a dialog waiting for approval", { status: "blocked" }, "blocked"],
]) {
  test(`refuses before typing: ${name}`, () => {
    const w = JSON.parse(fs.readFileSync(WORLD, "utf8"));
    Object.assign(w.terminals[0], patch);
    world(w);
    const r = go();
    assert.equal(r.code, code);
    assert.equal(sends().length, 0, "nothing typed");
    assert.equal(readState(P.file).questions[KEY].delivery, null, "the claim is released");
  });
}

test("offline and ambiguous sessions are refused", () => {
  answer({ P, hc: HC, key: "x#0", text: "x", env }); // import the question while the session is open
  world({ terminals: [{ address: "t1", pid: 4242, status: "idle", screen: OK_SCREEN, rollouts: [] }] });
  assert.equal(go().code, "offline");
  world({ terminals: [{ address: "t1", pid: 1, status: "idle", screen: OK_SCREEN, rollouts: [rollout] }, { address: "t2", pid: 2, status: "idle", screen: OK_SCREEN, rollouts: [rollout] }] });
  assert.equal(go().code, "ambiguous");
  assert.equal(sends().length, 0);
});

test("hc's own 'nothing was typed' refusals: status change is released, others fail", () => {
  world({ ...JSON.parse(fs.readFileSync(WORLD, "utf8")), send: "mismatch" });
  assert.equal(go().code, "status_changed");
  assert.equal(readState(P.file).questions[KEY].delivery, null);
  world({ ...JSON.parse(fs.readFileSync(WORLD, "utf8")), send: "nothing" });
  assert.equal(go().code, "send_failed");
  assert.equal(readState(P.file).questions[KEY].delivery.state, "failed");
});

test("an unclear hc failure is uncertain and blocks a resend until the person checked", () => {
  world({ ...JSON.parse(fs.readFileSync(WORLD, "utf8")), send: "broken" });
  assert.equal(go().code, "uncertain");
  assert.equal(readState(P.file).questions[KEY].delivery.state, "uncertain");
  world({ ...JSON.parse(fs.readFileSync(WORLD, "utf8")), send: "ok" });
  assert.equal(go().code, "uncertain", "no automatic resend");
  assert.equal(sends().length, 1);
  assert.equal(go("b", { afterCheck: true }).code, "delivered");
});

test("a send not seen in the transcript stays pending, never failed", () => {
  world({ ...JSON.parse(fs.readFileSync(WORLD, "utf8")), append: null });
  const r = answer({ P, hc: HC, key: KEY, text: "b", env, confirmMs: 500 });
  assert.deepEqual(r, { ok: true, code: "pending" });
  assert.equal(go().code, "already_sending");
});

test("invalid answers and unknown keys", () => {
  assert.equal(go("   ").code, "invalid_answer");
  assert.equal(go("x".repeat(4001)).code, "invalid_answer");
  assert.equal(answer({ P, hc: HC, key: "nope#0", text: "x", env }).code, "not_found");
});

test("locate: several conversations in one process need ours newest and the other quiet since the question", () => {
  const q = { rollout: "/a", asked_at: 1000, thread_id: "A" };
  const found = { ok: true, terminals: [{ terminal: "t1", pid: 1, status: "idle", rollouts: ["/a", "/b"] }] };
  const files = { "/a": { thread_id: "A" } };
  assert.equal(locate(q, found, files, (f) => ({ "/a": 5000, "/b": 500 })[f]).state, "live");
  const strict = { ...found, terminals: [{ ...found.terminals[0], strictRolloutAmbiguity: true }] };
  assert.equal(locate(q, strict, files, (f) => ({ "/a": 5000, "/b": 500 })[f]).state, "ambiguous", "Windows tree ownership does not establish which conversation receives the answer");
  assert.equal(locate(q, found, files, (f) => ({ "/a": 5000, "/b": 6000 })[f]).state, "ambiguous");
  assert.equal(locate(q, found, files, (f) => ({ "/a": 5000, "/b": 2000 })[f]).state, "ambiguous", "the other was written after the question");
  assert.equal(locate(q, found, { "/a": { thread_id: "B" } }).state, "ambiguous", "thread mismatch");
  assert.equal(locate(q, { ok: false }, files).state, "unknown");
});

test("checkScreen tolerance and the 1% floor", () => {
  assert.equal(checkScreen(OK_SCREEN, 12.4).ok, true);
  assert.equal(checkScreen(OK_SCREEN, 14).code, "different_conversation");
  assert.equal(checkScreen(OK_SCREEN.replace("12%", "1%"), 0.6).code, "identity_unconfirmed");
  assert.equal(checkScreen(OK_SCREEN.replace("12%", "0%"), 1.2).code, "identity_unconfirmed");
});

test("setStatus: dismiss an open question, restore it, refuse the rest", () => {
  answer({ P, hc: HC, key: "x#0", text: "x", env }); // creates the store from the rollout
  assert.equal(setStatus({ P, key: KEY, to: "dismissed" }).code, "dismissed");
  assert.equal(go().code, "not_open");
  assert.equal(setStatus({ P, key: KEY, to: "dismissed" }).code, "not_open");
  assert.equal(setStatus({ P, key: KEY, to: "open" }).code, "open");
  assert.equal(setStatus({ P, key: "nope", to: "open" }).code, "not_found");
});
