import crypto from "node:crypto";

// Reading Codex rollout records (one JSON object per line) and writing replies.
// Pure functions: no file system, no processes (only node:crypto for digests). Everything here is checked
// against records the Codex TUI (0.179) writes for request_user_input_async.

export const REPLY_OPEN = "<send_user_message_question_reply>";
export const REPLY_CLOSE = "</send_user_message_question_reply>";
const TOOL = "request_user_input_async";
// The Codex TUI leaves this many tokens out when it shows "Context N% used".
export const CONTEXT_BASELINE = 12000;

/** A question's stable key: the AgentMessage item id and the question's 0-based index. */
export const questionKey = (itemId, index) => `${itemId}#${index}`;

/** The questionItemId the TUI writes: a JSON string of [tool, item id, index]. */
export const questionItemId = (itemId, index) => JSON.stringify([TOOL, itemId, index]);

/** [item id, index] from a questionItemId, or null when it is not one of ours. */
export function parseQuestionItemId(s) {
  let v;
  try { v = JSON.parse(s); } catch { return null; }
  if (!Array.isArray(v) || v.length !== 3 || v[0] !== TOOL || typeof v[1] !== "string" || !v[1]) return null;
  const index = typeof v[2] === "number" ? v[2] : /^\d+$/.test(String(v[2])) ? Number(v[2]) : NaN;
  return Number.isInteger(index) && index >= 0 ? [v[1], index] : null;
}

/** A salted digest of an answer: enough to tell our own reply from another one
 *  in the transcript without keeping the answer itself. */
export const answerHash = (salt, text) => crypto.createHash("sha256").update(`${salt}\u0000${text}`).digest("hex");
export const newSalt = () => crypto.randomBytes(16).toString("hex");

/** The user message the TUI itself sends when a question is answered, byte for byte. */
export function formatReply(q, answer) {
  const entry = [{ answer, question: q.title, questionItemId: questionItemId(q.item_id, q.index) }];
  return `${REPLY_OPEN}\n${JSON.stringify(entry)}\n${REPLY_CLOSE}`;
}

/**
 * Answered question keys in a user message's text. Only a message that is the
 * reply envelope and nothing else counts (as every native reply is): it must
 * start with the opening tag and end with the closing tag, and what is between
 * them must parse as the reply array. A closing tag inside an answer is fine.
 */
export function repliesIn(text) {
  const out = [];
  if (typeof text !== "string") return out;
  const t = text.trim();
  if (!t.startsWith(REPLY_OPEN) || !t.endsWith(REPLY_CLOSE)) return out;
  let arr;
  try { arr = JSON.parse(t.slice(REPLY_OPEN.length, t.length - REPLY_CLOSE.length)); } catch { return out; }
  if (!Array.isArray(arr)) return out;
  for (const el of arr) {
    if (!el || typeof el !== "object" || typeof el.answer !== "string" || typeof el.question !== "string" || typeof el.questionItemId !== "string") continue;
    const id = parseQuestionItemId(el.questionItemId);
    if (id) out.push({ key: questionKey(id[0], id[1]), item_id: id[0], index: id[1], question: el.question, answer: el.answer });
  }
  return out;
}

/** The context percentage the TUI's footer shows for a token_count record's info, or null. */
export function contextPercent(info) {
  const used = info?.last_token_usage?.total_tokens, win = info?.model_context_window;
  if (!Number.isFinite(used) || !Number.isFinite(win) || win <= CONTEXT_BASELINE) return null;
  return Math.max(0, Math.min(100, ((used - CONTEXT_BASELINE) / (win - CONTEXT_BASELINE)) * 100));
}

const time = (ts) => { const n = Date.parse(ts); return Number.isFinite(n) ? n : null; };

// Lines worth parsing. Everything else (tool output, reasoning, deltas) is skipped
// without JSON.parse, which keeps a pass over a large rollout cheap.
const INTERESTING = ['"session_meta"', '"questions"', REPLY_OPEN, '"token_count"'];
export const interesting = (line) => INTERESTING.some((s) => line.includes(s));

/**
 * One rollout line as an event, or null:
 *  {kind:"meta", thread_id, cwd, originator, source, thread_source, at}
 *  {kind:"questions", thread_id, turn_id, item_id, at, questions:[{index,title,options}]}
 *  {kind:"reply", at, replies:[{key,item_id,index,question}]}
 *  {kind:"tokens", percent, at}
 * Replies count only from a real user message (an event_msg UserMessage item);
 * the same text inside a command, a tool call or its output is not a reply.
 */
export function parseLine(line) {
  if (!line || !interesting(line)) return null;
  let d;
  try { d = JSON.parse(line); } catch { return null; }
  const p = d?.payload;
  if (!p || typeof p !== "object") return null;
  const at = time(d.timestamp);
  if (d.type === "session_meta") {
    return { kind: "meta", thread_id: p.id ?? p.session_id ?? null, cwd: p.cwd ?? null, originator: p.originator ?? null, source: p.source ?? null, thread_source: p.thread_source ?? null, at };
  }
  if (d.type !== "event_msg") return null;
  if (p.type === "token_count") {
    const percent = contextPercent(p.info);
    return percent == null ? null : { kind: "tokens", percent, at };
  }
  if (p.type !== "item_completed" || !p.item || typeof p.item !== "object") return null;
  const it = p.item;
  if (it.type === "AgentMessage" && Array.isArray(it.questions) && it.questions.length && typeof it.id === "string") {
    const questions = [];
    it.questions.forEach((q, index) => {
      if (!q || typeof q.title !== "string" || !q.title.trim()) return;
      const options = Array.isArray(q.options) ? q.options.filter((o) => typeof o === "string" && o.trim()).slice(0, 12) : [];
      questions.push({ index, title: q.title, options });
    });
    if (!questions.length) return null;
    const asked = Number.isFinite(p.completed_at_ms) ? p.completed_at_ms : at;
    return { kind: "questions", thread_id: p.thread_id ?? null, turn_id: p.turn_id ?? null, item_id: it.id, at: asked, questions };
  }
  if (it.type === "UserMessage" && Array.isArray(it.content)) {
    const replies = it.content.flatMap((c) => (c?.type === "text" ? repliesIn(c.text) : []));
    return replies.length ? { kind: "reply", at: Number.isFinite(p.completed_at_ms) ? p.completed_at_ms : at, replies } : null;
  }
  return null;
}

const PLACEHOLDERS = ["Ask Codex to do anything", "Ask a follow-up question"];
// The footer is the last lines of the screen: a status line whose last part is
// the context use, then one or more hint lines made only of known hints. Both are
// matched whole and only at the end of the screen, so text typed into the
// composer (which is always above the footer) cannot pass for it.
const STATUS = /^ {2}(?:\S.* · )?(?:Context (\d{1,3})% used|(\d{1,3})% context left)\s*$/;
const HINTS = new Set(["← for agents", "? for shortcuts", "tab to queue message", "esc to interrupt", "enter to send", "shift+enter for newline", "⏎ send", "ctrl+j newline"]);
const isHint = (l) => /^ {2}\S/.test(l) && l.trim().split(" · ").every((h) => HINTS.has(h.trim()));

/** The footer on a Codex screen: {status, percent} with the status line's index, or null. */
function footer(lines) {
  let i = lines.length - 1;
  while (i >= 0 && !lines[i].trim()) i--;
  let hints = 0;
  while (i >= 0 && isHint(lines[i])) { i--; hints++; }
  if (!hints || i < 0) return null;
  const m = lines[i].match(STATUS);
  if (!m) return null;
  return { status: i, percent: m[1] != null ? Number(m[1]) : 100 - Number(m[2]) };
}

/** The footer's context use on a Codex screen ("Context 12% used" or "88% context left"), or null. */
export function footerPercent(screen) {
  return footer(String(screen ?? "").split("\n"))?.percent ?? null;
}

/**
 * The Codex composer on a screen: {found, empty, text}. The composer is the
 * "› " line above the footer (see footer()). It counts as empty only when its
 * line is exactly one of the TUI's placeholders and every line between it and
 * the footer is blank. Anything else, a blank composer line included, may be
 * someone's draft; an unknown footer means not found. Limit: plain screen text
 * has no colours, so a draft typed to read exactly like a placeholder looks empty.
 */
export function composerState(screen) {
  const lines = String(screen ?? "").split("\n");
  const f = footer(lines);
  if (!f) return { found: false, empty: false, text: null };
  let start = -1;
  for (let i = f.status - 1; i >= 0 && i >= f.status - 40; i--) if (/^›(\s|$)/.test(lines[i])) { start = i; break; }
  if (start < 0) return { found: false, empty: false, text: null };
  const first = lines[start].replace(/^›\s?/, "").trim();
  const rest = lines.slice(start + 1, f.status).map((l) => l.trim()).filter(Boolean);
  const text = [first, ...rest].join("\n");
  return { found: true, empty: PLACEHOLDERS.includes(first) && rest.length === 0, text };
}
