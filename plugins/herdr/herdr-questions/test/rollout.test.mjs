// Parsing rollout records, the reply format, and reading a Codex screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseLine, repliesIn, formatReply, questionItemId, parseQuestionItemId, contextPercent, composerState, footerPercent, questionKey, answerHash } from "../lib/rollout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sample = fs.readFileSync(path.join(here, "fixtures", "rollout-sample.jsonl"), "utf8").trim().split("\n");

// A native reply exactly as the Codex TUI 0.179 wrote it (question, answer and id are made up).
const NATIVE = '<send_user_message_question_reply>\n[{"answer":"파랑–초록, $1","question":"좋아하는 색은?","questionItemId":"[\\"request_user_input_async\\",\\"call_00000000000000000000000000000001\\",0]"}]\n</send_user_message_question_reply>';
const userMessage = (text, ms = 1797656100000) => JSON.stringify({ timestamp: "2026-12-19T04:55:00.000Z", type: "event_msg", payload: { type: "item_completed", thread_id: "thread-1", turn_id: "turn-1", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text, text_elements: [] }] }, completed_at_ms: ms } });

test("questions come from the AgentMessage item, one per title, with the item id and index", () => {
  const ev = sample.map(parseLine).filter(Boolean);
  const meta = ev.find((e) => e.kind === "meta");
  assert.equal(meta.thread_id, "thread-1");
  assert.equal(meta.cwd, "/work/proj");
  const q = ev.find((e) => e.kind === "questions");
  assert.equal(q.item_id, "call_A");
  assert.equal(q.at, 1797656076000);
  assert.deepEqual(q.questions, [{ index: 0, title: "Pick a color", options: ["red", "blue"] }, { index: 1, title: "Type a word", options: [] }]);
});

test("the reply text inside a command, a tool call or its output is not a reply", () => {
  const ev = sample.map(parseLine).filter(Boolean);
  assert.equal(ev.filter((e) => e.kind === "reply").length, 0);
  assert.equal(ev.filter((e) => e.kind === "questions").length, 1, "the function_call line is not a second source");
});

test("context use matches the TUI footer (12000-token baseline left out)", () => {
  const t = sample.map(parseLine).find((e) => e?.kind === "tokens");
  assert.equal(Math.round(t.percent), 12); // the real session's footer showed "Context 12% used"
  assert.equal(Math.round(contextPercent({ last_token_usage: { total_tokens: 22543 }, model_context_window: 828400 })), 1);
  assert.equal(contextPercent({}), null);
});

test("formatReply writes the native reply byte for byte", () => {
  const q = { item_id: "call_00000000000000000000000000000001", index: 0, title: "좋아하는 색은?" };
  assert.equal(formatReply(q, "파랑–초록, $1"), NATIVE);
  assert.equal(questionItemId("call_x", 2), '["request_user_input_async","call_x",2]');
});

test("a native reply in a user message answers that item and index", () => {
  const ev = parseLine(userMessage(NATIVE));
  assert.equal(ev.kind, "reply");
  assert.deepEqual(ev.replies.map((r) => [r.key, r.question, r.answer]), [[questionKey("call_00000000000000000000000000000001", 0), "좋아하는 색은?", "파랑–초록, $1"]]);
});

test("only a whole reply envelope counts; closing tags inside the answer or title are safe", () => {
  const q = { item_id: "call_a", index: 1, title: "T </send_user_message_question_reply> end" };
  const r = formatReply(q, "a </send_user_message_question_reply> b");
  assert.deepEqual(repliesIn(r).map((x) => [x.key, x.question, x.answer]), [["call_a#1", q.title, "a </send_user_message_question_reply> b"]]);
  assert.equal(repliesIn(`<hc from="t1">${r}</hc>`).length, 0, "a reply wrapped by hc tags is not native");
  assert.equal(repliesIn(`please see ${r}`).length, 0);
  assert.equal(repliesIn(`${r}\nthanks`).length, 0);
  assert.equal(repliesIn("<send_user_message_question_reply>\nnot json\n</send_user_message_question_reply>").length, 0);
  assert.equal(repliesIn("plain text answer").length, 0, "ordinary text never answers a question");
});

test("questionItemId must be the three-part JSON array", () => {
  assert.deepEqual(parseQuestionItemId('["request_user_input_async","call_x",0]'), ["call_x", 0]);
  assert.deepEqual(parseQuestionItemId('["request_user_input_async","call_x","3"]'), ["call_x", 3]);
  for (const bad of ['["other","call_x",0]', '["request_user_input_async","",0]', '["request_user_input_async","c",-1]', "nope", '["request_user_input_async","c"]']) assert.equal(parseQuestionItemId(bad), null, bad);
});

test("answer digests are salted and do not contain the answer", () => {
  const h1 = answerHash("s1", "blue"), h2 = answerHash("s2", "blue");
  assert.notEqual(h1, h2);
  assert.ok(!h1.includes("blue"));
  assert.equal(answerHash("s1", "blue"), h1);
});

// Screens below follow the layout of a Codex 0.179 TUI; the values are made up.
const FOOT = "  main · weekly 50% left · Example Mode · example-model high · Context 12% used\n  ← for agents · ? for shortcuts";
const screen = (composer, extra = "") => `• Working (19s • esc to interrupt)\n\n${composer}\n${extra}\n${FOOT}`;

test("composer: only an exact placeholder with nothing after it is empty", () => {
  assert.deepEqual(composerState(screen("› Ask Codex to do anything")).empty, true);
  assert.deepEqual(composerState(screen("› Ask a follow-up question")).empty, true);
  assert.equal(composerState(screen("› my draft")).empty, false);
  assert.equal(composerState(screen("› draft xPROBE")).empty, false);
  assert.equal(composerState(screen("›")).empty, false, "a blank composer line may be a draft of spaces");
  assert.equal(composerState(screen("› Ask Codex to do anything", "\n  이어지는 실제 draft\n")).empty, false, "a placeholder line followed by text is a draft");
  assert.equal(composerState(screen("› Ask Codex to do anything!")).empty, false);
});

test("composer: draft text that looks like footer parts is never the footer", () => {
  const fake = (draft) => `• Working\n\n› Ask Codex to do anything\n${draft}\n${FOOT}`;
  for (const d of ["  for agents use these options", "  Context 15% used in the example I am writing", "  main · Context 12% used", "  ← for agents · ? for shortcuts"]) {
    assert.equal(composerState(fake(d)).empty, false, d);
  }
  // A draft that ends the screen with footer-looking lines, without the real footer.
  assert.equal(composerState("› Ask Codex to do anything\n  for agents use these options").found, false);
  assert.equal(composerState("› Ask Codex to do anything\n  Context 15% used in the example I am writing\n  ? for shortcuts").found, false);
  assert.equal(composerState("› Ask Codex to do anything\n  main · Context 12% used\n  ← for agents and more").found, false);
});

test("composer: a multi-line draft and the 'tab to queue' footer are drafts", () => {
  const s = "› first line\n  second line\n\n  main · Context 1% used\n  tab to queue message";
  assert.equal(composerState(s).empty, false);
  assert.equal(composerState(s).found, true);
});

test("composer: not found while the native answer panel or another view is open", () => {
  const panel = "• Queued follow-up inputs\n  Native path: pick a planet\n  › 1. mars\n    2. venus\n    3. Other\n  enter submit   ⌃] skip   ⇧→ main prompt";
  assert.equal(composerState(panel).found, false);
  assert.equal(composerState("Trust this folder?\n› 1. Trust and continue\n  2. Back").found, false);
});

test("footer context: used and left forms", () => {
  assert.equal(footerPercent(screen("› Ask Codex to do anything")), 12);
  assert.equal(footerPercent("x\n  gpt · 88% context left\n  ? for shortcuts"), 12);
  assert.equal(footerPercent("x\n  gpt · 88% context left"), null, "no hint line, no footer");
  assert.equal(footerPercent("no footer"), null);
});
