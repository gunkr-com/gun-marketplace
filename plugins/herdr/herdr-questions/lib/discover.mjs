// Which Herdr terminal runs which Codex conversation, from evidence only:
// herdr-core says which program is in the foreground of each terminal (its pid),
// and the operating system says which rollout files that process has open.
// A folder alone is never used: two Codex sessions in one project look alike.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROLLOUT = /(^|[\\/])rollout-[^\\/]*\.jsonl$/;

/** Environment for hc without this process's own terminal identity, so a send is
 *  typed as plain text (inside a Herdr terminal, hc would wrap it in <hc> tags). */
export function hcEnv(env = process.env) {
  const out = { ...env };
  delete out.HC_TERMINAL_ID;
  delete out.HC_SCOPE;
  return out;
}

export function findHc(env = process.env) {
  if (env.HERDR_QUESTIONS_HC) return env.HERDR_QUESTIONS_HC;
  const name = process.platform === "win32" ? "hc.exe" : "hc";
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    const p = dir && path.join(dir, name);
    try { if (p && fs.statSync(p).isFile()) { fs.accessSync(p, fs.constants.X_OK); return p; } } catch {}
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const candidates = [path.join(home, ".local", "bin", name), "/opt/homebrew/bin/hc", "/usr/local/bin/hc"];
  if (process.platform === "win32" && env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, "Programs", "herdr-core", name));
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

/** Runs hc; returns {ok, code, json, out}. Never throws. */
export function runHc(hc, args, { timeout = 15_000, env = process.env } = {}) {
  const r = spawnSync(hc, args, { encoding: "utf8", timeout, env: hcEnv(env), maxBuffer: 32 * 1024 * 1024 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { ok: r.status === 0, code: r.status, json, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() || String(r.error?.message ?? "") };
}

/** A terminal whose foreground program is the Codex CLI. */
export function isCodexTerminal(t) {
  const fg = t?.foreground;
  if (!fg || !Number.isInteger(fg.pid)) return false;
  const exe = path.win32.basename(String(fg.argv?.[0] ?? fg.name ?? "")).toLowerCase();
  const name = String(fg.name ?? "").toLowerCase();
  return name === "codex" || name === "codex.exe" || exe === "codex" || exe === "codex.exe";
}

/** Open rollout files per pid. Windows queries Restart Manager for files in Codex's sessions directory. */
export function openRollouts(pids, { platform = process.platform, lsof = "lsof", proc = "/proc", env = process.env, codexTrees = false, sessionsRoot = path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions") } = {}) {
  const out = new Map(pids.map((p) => [p, []]));
  if (!pids.length) return { map: out, ok: true };
  if (platform === "win32") {
    // Resolve the actual directory before enumeration (e.g. an 8.3 profile
    // alias or junction in CODEX_HOME). Keep rollout keys stable across polls.
    let rootPath;
    try { rootPath = fs.realpathSync.native(sessionsRoot); } catch { return { map: out, ok: false }; }
    const root = env.SystemRoot || env.WINDIR;
    const powershell = root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
    const helper = fileURLToPath(new URL("./windows-rollouts.ps1", import.meta.url));
    const r = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-File", helper, "-SessionRoot", rootPath, "-ProcessIds", pids.join(","), ...(codexTrees ? ["-CodexTrees"] : [])], {
      encoding: "utf8", env, timeout: 25_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
    if (r.error || r.status !== 0) return { map: out, ok: false };
    return parseWindowsRollouts(r.stdout, out);
  }
  if (platform === "linux") {
    for (const pid of pids) {
      let fds = [];
      try { fds = fs.readdirSync(path.join(proc, String(pid), "fd")); } catch { continue; }
      for (const fd of fds) {
        let target;
        try { target = fs.readlinkSync(path.join(proc, String(pid), "fd", fd)); } catch { continue; }
        if (ROLLOUT.test(target) && !out.get(pid).includes(target)) out.get(pid).push(target);
      }
    }
    return { map: out, ok: true };
  }
  if (platform !== "darwin") return { map: out, ok: false };
  const r = spawnSync(lsof, ["-n", "-P", "-a", "-p", pids.join(","), "-d", "0-9999", "-Fpn"], { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  // lsof exits 1 when some pid has no matching files; its output is still good.
  if (r.error || (r.status !== 0 && r.status !== 1)) return { map: out, ok: false };
  return { map: parseLsof(r.stdout, out), ok: true };
}

/** The helper must account for every requested PID and return only rollout paths. */
export function parseWindowsRollouts(text, out) {
  const failed = { map: out, ok: false };
  let rows;
  try { rows = JSON.parse(text); } catch { return failed; }
  if (!Array.isArray(rows) || rows.length !== out.size) return failed;
  const seen = new Map();
  for (const row of rows) {
    if (!out.has(row?.pid) || seen.has(row.pid) || !Array.isArray(row.files) ||
        !row.files.every((f) => typeof f === "string" && path.win32.isAbsolute(f) && ROLLOUT.test(f))) return failed;
    seen.set(row.pid, [...new Set(row.files)]);
  }
  return { map: seen, ok: true };
}

/** Parses `lsof -Fpn` output into pid -> rollout paths. */
export function parseLsof(text, out = new Map()) {
  let pid = null;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("p")) { pid = Number(line.slice(1)); if (!out.has(pid)) out.set(pid, []); }
    else if (line.startsWith("n") && pid != null) {
      const name = line.slice(1);
      if (ROLLOUT.test(name) && !out.get(pid).includes(name)) out.get(pid).push(name);
    }
  }
  return out;
}

/**
 * Live Codex terminals with the rollouts their foreground process has open:
 * [{terminal, pid, cwd, space, tab, where, status, rollouts:[path]}].
 * {ok:false} when hc or the open-file lookup could not answer (then nothing
 * may be concluded about which sessions are offline).
 */
export function discover({ hc, env = process.env, platform = process.platform, lsof } = {}) {
  if (!hc) return { ok: false, reason: "hc not found", terminals: [] };
  const r = runHc(hc, ["ls", "--json"], { env });
  const list = Array.isArray(r.json) ? r.json : Array.isArray(r.json?.terminals) ? r.json.terminals : null;
  if (!r.ok || !list) return { ok: false, reason: `hc ls failed: ${r.out.split("\n")[0]}`, terminals: [] };
  // `hc ls` names the program; only `hc get` has the foreground process and labels.
  const codex = [], skipped = [];
  for (const s of list) {
    // Qualified addresses are on another machine. Their PIDs must never be
    // matched against this machine's open files.
    if (typeof s?.address !== "string" || s.address.includes("/") || s.state !== "live" || (s.agent !== "codex" && !isCodexTerminal(s))) continue;
    const g = runHc(hc, ["get", "--json", s.address], { env, timeout: 8000 });
    // A terminal that ended between `ls` and `get` is simply gone; only it is left out.
    if (!g.ok || !g.json) { skipped.push(s.address); continue; }
    const t = { ...s, ...g.json, where: g.json.labels?.where ?? s.where ?? null };
    // Windows ConPTY may report the shell even when Codex is running below it.
    // Restart Manager will only match files held by its actual Codex tree.
    const windowsShell = platform === "win32" && s.agent === "codex" && Number.isInteger(t.foreground?.pid) && t.foreground.pid === t.pid;
    if (t.state === "live" && (isCodexTerminal(t) || windowsShell)) codex.push(t);
  }
  // HERDR_QUESTIONS_LSOF: an lsof-compatible program (tests use a stand-in).
  const lsofBin = lsof ?? env.HERDR_QUESTIONS_LSOF;
  const open = openRollouts([...new Set(codex.map((t) => t.foreground.pid))], { platform: lsofBin ? "darwin" : platform, env, codexTrees: true, ...(lsofBin ? { lsof: lsofBin } : {}) });
  if (!open.ok) return { ok: false, reason: `cannot list open files on ${platform}`, terminals: [] };
  return {
    ok: true,
    skipped,
    terminals: codex.map((t) => ({
      terminal: t.address,
      pid: t.foreground.pid,
      cwd: t.foreground.cwd ?? t.cwd ?? null,
      space: t.labels?.["herdr.space"] ?? null,
      tab: t.labels?.["herdr.tab"] ?? null,
      where: t.where ?? null,
      name: t.name ?? null,
      status: typeof t.status === "string" ? t.status : t.status?.state ?? null,
      rollouts: open.map.get(t.foreground.pid) ?? [],
      strictRolloutAmbiguity: platform === "win32" && !lsofBin,
    })),
  };
}
