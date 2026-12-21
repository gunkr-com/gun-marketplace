#!/usr/bin/env node
// herdr-questions: the collector and sender behind the Herdr question badge.
//
//   herdr-questions snapshot            collect, then print open and recent questions (JSON)
//   herdr-questions count               collect, then print only counts (JSON, no question text)
//   herdr-questions answer <key> <text> [--after-check]
//                                       type the answer into the session that asked (JSON);
//                                       --after-check: the person checked the session after an
//                                       uncertain send and asks to send again
//   herdr-questions dismiss <key>       hide an open question (it stays until pruned)
//   herdr-questions restore <key>       bring a dismissed question back
//
// Exit 0 with JSON on stdout; exit 2 for a usage error. Question text and options
// are kept only in <home>/state/questions.json (owner-only); answers are never stored.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { homeDir, statePaths, withState, readState } from "../lib/store.mjs";
import { discover, findHc } from "../lib/discover.mjs";
import { collect } from "../lib/collect.mjs";
import { answer, setStatus, locate } from "../lib/send.mjs";
import { mergeRemote, dispatchRemote } from "../lib/remote.mjs";

// Installed, this file is <home>/bin/herdr-questions.mjs and keeps its store in
// <home>/state, whatever the environment says. From a source checkout it uses
// HERDR_QUESTIONS_HOME, else <HERDR_APP_HOME or ~/.config/herdr-app>/questions.
const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ownHome = (() => { try { return JSON.parse(fs.readFileSync(path.join(here, "install.json"), "utf8")).package === "herdr-questions"; } catch { return false; } })();
const P = statePaths(ownHome ? here : homeDir());
const out = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const usage = (m) => { process.stderr.write(`herdr-questions: ${m}\nusage: herdr-questions snapshot|count|answer <key> <text>|dismiss <key>|restore <key>\n`); process.exit(2); };
const sessionsRoot = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
// install.mjs records where hc is: Herdr runs this without the person's shell PATH.
let installed = {};
try { installed = JSON.parse(fs.readFileSync(path.join(P.home, "install.json"), "utf8")); } catch {}
const hc = findHc(process.env.HERDR_QUESTIONS_HC || !installed.hc ? process.env : { ...process.env, HERDR_QUESTIONS_HC: installed.hc });
const [cmd, ...args] = process.argv.slice(2);
const localOnly = process.env.HERDR_QUESTIONS_LOCAL_ONLY === "1";

function combinedView(withText) {
  const local = view(pass(), withText);
  return localOnly ? local : mergeRemote(local, { hc });
}

function pass() {
  let found = { ok: false, terminals: [] }, view = null;
  try {
    found = discover({ hc }); // processes run before the lock, never inside it
    view = withState(P, (state) => { collect(state, found, { sessionsRoot }); });
  } catch (e) {
    // Busy: someone else is collecting; show what is stored.
    view = readState(P.file);
  }
  return { state: view, found };
}

function project(q, f) {
  const cwd = f?.cwd ?? q.cwd;
  return cwd ? path.basename(cwd) || cwd : null;
}

function view({ state, found }, withText) {
  const now = Date.now();
  const termInfo = new Map(found.terminals.map((t) => [t.terminal, t]));
  const qs = Object.values(state.questions).sort((a, b) => a.asked_at - b.asked_at);
  const open = qs.filter((q) => q.status === "open");
  const res = {
    schema: 1,
    generated_at: now,
    discovery: found.ok ? "ok" : "unavailable",
    open: open.length,
    oldest_at: open.length ? open[0].asked_at : null,
    pending: qs.filter((q) => q.delivery?.state === "pending").length,
    failed: open.filter((q) => q.delivery?.state === "failed").length,
  };
  if (!withText) return res;
  res.questions = qs.map((q) => {
    const f = state.files[q.rollout];
    const loc = locate(q, found, state.files);
    const t = loc.terminal ? termInfo.get(loc.terminal) : null;
    return {
      key: q.key, title: q.title, options: q.options, index: q.index, count: q.count,
      status: q.status, asked_at: q.asked_at, answered_at: q.answered_at ?? null, answered_by: q.answered_by ?? null,
      dismissed_at: q.dismissed_at ?? null,
      delivery: q.delivery ? { state: q.delivery.state, reason: q.delivery.reason ?? null, at: q.delivery.at ?? q.delivery.sent_at } : null,
      project: project(q, f), thread: q.thread_id ? q.thread_id.slice(-8) : null,
      session: { state: loc.state, reason: loc.reason ?? null, terminal: loc.terminal ?? null, where: t?.where ?? null, status: t?.status ?? null },
    };
  });
  return res;
}

switch (cmd) {
  case "snapshot": out(await combinedView(true)); break;
  case "count": out(await combinedView(false)); break;
  case "answer": {
    const afterCheck = args[2] === "--after-check";
    const [key, text] = args;
    if (!key || text == null || args.length !== (afterCheck ? 3 : 2)) usage("answer needs <key> <text> [--after-check]");
    const remote = localOnly ? null : dispatchRemote({ hc, cmd, key, text, afterCheck });
    out(remote ?? answer({ P, hc, key, text, sessionsRoot, afterCheck }));
    break;
  }
  case "dismiss": case "restore": {
    if (args.length !== 1) usage(`${cmd} needs <key>`);
    try {
      const remote = localOnly ? null : dispatchRemote({ hc, cmd, key: args[0] });
      out(remote ?? setStatus({ P, key: args[0], to: cmd === "dismiss" ? "dismissed" : "open" }));
    } catch (e) { out({ ok: false, code: e.code === "EBUSY" ? "busy" : "unknown" }); }
    break;
  }
  default: usage(cmd ? `unknown command ${cmd}` : "no command");
}
