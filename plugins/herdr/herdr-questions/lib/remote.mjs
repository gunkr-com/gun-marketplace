// A remote machine owns its question store and is the only host that can
// validate the relationship between a terminal and its open transcript.
import { execFile, spawnSync } from "node:child_process";
import { hcEnv } from "./discover.mjs";

const REMOTE_PREFIX = "remote:";

// This bootstrap is fixed. The question key and user answer travel through
// stdin as JSON, never as code or a command composed by the local client.
const BOOTSTRAP = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const cmd = request.command;
const args = request.args;
const valid = Array.isArray(args) && args.every(a => typeof a === "string") && (
  (["snapshot", "count"].includes(cmd) && !args.length) ||
  (["dismiss", "restore"].includes(cmd) && args.length === 1) ||
  (cmd === "answer" && (args.length === 2 || (args.length === 3 && args[2] === "--after-check")))
);
if (!valid) process.exit(2);
const app = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
const home = process.env.HERDR_QUESTIONS_HOME || path.join(app, "questions");
let installed;
try { installed = JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8")); } catch {}
if (installed?.package !== "herdr-questions") {
  process.stdout.write(JSON.stringify({ remote_error: "not_installed" }));
  process.exit(0);
}
const env = { ...process.env, HERDR_QUESTIONS_LOCAL_ONLY: "1" };
delete env.HC_TERMINAL_ID;
delete env.HC_SCOPE;
// Older collectors do not exclude foreign terminal PIDs. They can safely
// service this request only on a host without additional configured peers.
const version = String(installed.version || "").match(/^(\d+)\.(\d+)\.(\d+)$/);
const localOnlySupported = version && (Number(version[1]) > 0 || Number(version[2]) > 1 || (Number(version[2]) === 1 && Number(version[3]) >= 2));
if (!localOnlySupported) {
  const listed = spawnSync(installed.hc || "hc", ["machine", "ls", "--json"], { encoding: "utf8", env, timeout: 4000 });
  let peers;
  try { peers = JSON.parse(listed.stdout).machines; } catch {}
  if (listed.status !== 0 || !Array.isArray(peers) || peers.length) {
    process.stdout.write(JSON.stringify({ remote_error: "update_required" }));
    process.exit(0);
  }
}
const child = spawnSync(installed.node || process.execPath, [path.join(home, "bin", "herdr-questions.mjs"), cmd, ...args], {
  encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024,
});
if (child.status !== 0) process.exit(1);
process.stdout.write(child.stdout);
`;

function runRemoteHc(hc, args, { env = process.env, timeout = 6000, input } = {}) {
  const result = spawnSync(hc, args, {
    env: hcEnv(env), encoding: "utf8", timeout, input,
    windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function runRemoteHcAsync(hc, args, { env = process.env, timeout = 6000, input } = {}) {
  return new Promise(resolve => {
    const child = execFile(hc, args, { env: hcEnv(env), encoding: "utf8", timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve(null); return; }
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function parseMachines(result) {
  if (!Array.isArray(result?.machines)) return null;
  return result.machines.filter(m => typeof m.id === "string" && m.id && typeof m.name === "string" && m.name);
}

function listMachines(hc, env, run) {
  return hc ? parseMachines(run(hc, ["machine", "ls", "--json"], { env })) : null;
}

function invoke(hc, machine, command, args, env, run) {
  const seconds = command === "answer" ? 240 : ["snapshot", "count"].includes(command) ? 45 : 12;
  return run(hc, ["exec", "--on", machine.name, "--timeout", String(seconds), "-i", "node", "-e", BOOTSTRAP], {
    env, timeout: seconds * 1000 + 2000, input: JSON.stringify({ command, args }),
  });
}

function namespacedKey(id, key) {
  return `${REMOTE_PREFIX}${encodeURIComponent(id)}:${encodeURIComponent(key)}`;
}

function parseRemoteKey(key) {
  if (typeof key !== "string" || !key.startsWith(REMOTE_PREFIX)) return null;
  const parts = key.slice(REMOTE_PREFIX.length).split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { invalid: true };
  try { return { id: decodeURIComponent(parts[0]), key: decodeURIComponent(parts[1]) }; } catch { return { invalid: true }; }
}

function validView(view, withText) {
  return view?.schema === 1 && ["ok", "unavailable"].includes(view.discovery) &&
    [view.open, view.pending, view.failed].every(n => Number.isSafeInteger(n) && n >= 0) &&
    (view.oldest_at === null || Number.isFinite(view.oldest_at)) &&
    (!withText || (Array.isArray(view.questions) && view.questions.every(q => typeof q?.key === "string")));
}

/** Merge the machine-local view with each remote collector. Counts use the
 * remote count endpoint so question text is transferred only when requested. */
export async function mergeRemote(localView, { hc, env = process.env, run = runRemoteHcAsync } = {}) {
  const withText = Array.isArray(localView.questions);
  const view = { ...localView, ...(withText ? { questions: [...localView.questions] } : {}), remote_sources: [] };
  const machines = hc ? parseMachines(await run(hc, ["machine", "ls", "--json"], { env })) : null;
  if (!machines) return { ...view, discovery: "unavailable" };
  await Promise.all(machines.map(async machine => {
    const source = { id: machine.id, name: machine.name, state: "unavailable" };
    view.remote_sources.push(source);
    if (machines.filter(m => m.id === machine.id || m.name === machine.name).length !== 1 || machine.state !== "connected") {
      view.discovery = "unavailable";
      return;
    }
    const remote = await invoke(hc, machine, withText ? "snapshot" : "count", [], env, run);
    if (!validView(remote, withText)) {
      source.state = ["not_installed", "update_required"].includes(remote?.remote_error) ? remote.remote_error : "unavailable";
      view.discovery = "unavailable";
      return;
    }
    source.state = remote.discovery;
    source.open = remote.open;
    if (remote.discovery !== "ok") view.discovery = "unavailable";
    view.open += remote.open;
    view.pending += remote.pending;
    view.failed += remote.failed;
    if (remote.oldest_at !== null) view.oldest_at = view.oldest_at === null ? remote.oldest_at : Math.min(view.oldest_at, remote.oldest_at);
    if (withText) for (const q of remote.questions) {
      const session = q.session ?? {};
      view.questions.push({
        ...q, key: namespacedKey(machine.id, q.key), machine: machine.name,
        session: { ...session, terminal: session.terminal ? `${machine.name}/${session.terminal}` : null,
          where: [machine.name, session.where].filter(Boolean).join(" · ") },
      });
    }
  }));
  if (withText) view.questions.sort((a, b) => a.asked_at - b.asked_at);
  return view;
}

/** Route a namespaced action to the same remote machine. A missing response to
 * an answer request is uncertain because input may already have been sent. */
export function dispatchRemote({ hc, cmd, key, text, afterCheck = false, env = process.env, run = runRemoteHc }) {
  const parsed = parseRemoteKey(key);
  if (!parsed) return null;
  if (parsed.invalid || !["answer", "dismiss", "restore"].includes(cmd)) return { ok: false, code: "not_found" };
  const machines = listMachines(hc, env, run);
  const matches = machines?.filter(m => m.id === parsed.id) ?? [];
  if (matches.length !== 1 || matches[0].state !== "connected" || machines.filter(m => m.name === matches[0].name).length !== 1) return { ok: false, code: "unknown" };
  const args = cmd === "answer" ? [parsed.key, text, ...(afterCheck ? ["--after-check"] : [])] : [parsed.key];
  if (args.some(a => typeof a !== "string")) return { ok: false, code: "not_found" };
  const response = invoke(hc, matches[0], cmd, args, env, run);
  if (["not_installed", "update_required"].includes(response?.remote_error)) return { ok: false, code: "unknown" };
  if (typeof response?.ok !== "boolean" || typeof response.code !== "string") return { ok: false, code: cmd === "answer" ? "uncertain" : "unknown" };
  return response;
}
