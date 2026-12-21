// Shared by install.mjs, uninstall.mjs and status.mjs: where things live, how to
// find herdr-app and Node.js, how to tell this package's files from someone
// else's, and the one layout edit it makes: the tab bar block ("tabs") becomes a
// row of the tab bar and a narrow "questions" block on its right.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

export const VERSION = "0.1.2";
export const MIN_NODE = 22;
export const PACKAGE = "herdr-questions";
export const MODS = ["herdr-questions-badge", "herdr-questions-detail"];
export const BADGE = "herdr-questions-badge";
export const ROW = "questions-top";
export const BLOCK = "questions";
export const TABS = "tabs";
export const BADGE_PX = 176;
export const LANGUAGES = ["en", "ko"];
const MARK = 'PACKAGE = "herdr-questions"';

export function paths(env = process.env) {
  const app = env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
  const home = env.HERDR_QUESTIONS_HOME || path.join(app, "questions");
  return { app, home, mods: path.join(app, "mods"), layouts: path.join(app, "layouts"), info: path.join(home, "install.json"), backups: path.join(home, "backups"), state: path.join(home, "state") };
}

export const supportedPlatform = (p = process.platform) => p === "darwin" || p === "linux" || p === "win32";

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

/** Write beside the target and rename over it, keeping an existing file's mode. */
export function writeAtomic(file, text, mode = null) {
  let m = mode ?? 0o644;
  if (mode == null) try { m = fs.statSync(file).mode & 0o777; } catch {}
  const tmp = `${file}.tmp-${process.pid}`;
  try { fs.writeFileSync(tmp, text, { mode: m }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

export const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
export const layoutFile = (P, name) => path.join(P.layouts, `${name}.json`);
export const validLayoutName = (name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.endsWith(".json");
export const layoutText = (layout) => JSON.stringify(layout, null, 2) + "\n";

const isExec = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
export function which(name) {
  const executable = process.platform === "win32" && !path.extname(name) ? `${name}.exe` : name;
  for (const dir of (process.env.PATH || "").split(path.delimiter)) if (dir && isExec(path.join(dir, executable))) return path.join(dir, executable);
  return null;
}

/** herdr-app: HERDR_APP_BIN, else PATH, else the usual install locations. */
export function findHerdrApp() {
  if (process.env.HERDR_APP_BIN) return isExec(process.env.HERDR_APP_BIN) ? process.env.HERDR_APP_BIN : null;
  const cands = [which("herdr-app"), path.join(os.homedir(), ".local", "bin", "herdr-app")];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, "Programs", "herdr-app", "herdr-app.exe"));
  if (process.platform === "darwin") cands.push("/Applications/Herdr.app/Contents/MacOS/Herdr", path.join(os.homedir(), "Applications", "Herdr.app", "Contents", "MacOS", "Herdr"));
  return cands.find((p) => p && isExec(p)) ?? null;
}

/** hc (herdr-core): HERDR_QUESTIONS_HC, else PATH, else ~/.local/bin. */
export function findHcBin() {
  if (process.env.HERDR_QUESTIONS_HC) return isExec(process.env.HERDR_QUESTIONS_HC) ? process.env.HERDR_QUESTIONS_HC : null;
  const cands = [which("hc"), path.join(os.homedir(), ".local", "bin", "hc")];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, "Programs", "herdr-core", "hc.exe"));
  return cands.find((p) => p && isExec(p)) ?? null;
}

/** The Node.js to bake into the mods: HERDR_QUESTIONS_NODE, else a launcher on PATH
 *  (or a usual bin folder) that resolves to this very node, else this node. */
export function stableNode() {
  if (process.env.HERDR_QUESTIONS_NODE) return process.env.HERDR_QUESTIONS_NODE;
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const self = real(process.execPath);
  return [which("node"), "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find((p) => p && isExec(p) && real(p) === self) ?? process.execPath;
}

export function nodeMajor(bin) {
  const r = spawnSync(bin, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 10_000 });
  const m = r.status === 0 && String(r.stdout).trim().match(/^(\d+)\./);
  return m ? Number(m[1]) : null;
}

/** Run herdr-app; returns {ok, out}. Never throws. Only check and status are used. */
export function herdr(bin, args, timeout = 60_000) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return { ok: r.status === 0 && !/^\s*\{\s*"error"/.test(r.stdout ?? ""), out: out || String(r.error?.message ?? "") };
}

/** The layout the person has selected, from Herdr's shared state (read only). */
export const selectedLayout = (P) => readJson(path.join(P.app, "shared.json"))?.layout ?? null;

/** Herdr's own layouts are replaced on every start, so they are never edited. */
export function isShippedLayout(P, name) {
  const installed = readJson(path.join(P.app, "installed.json"), {}) ?? {};
  if (Object.keys(installed).some((k) => k === `layout:${name}`)) return true;
  if (["main", "terminals", "win98"].includes(name)) return !readJson(layoutFile(P, name))?.cloned_from;
  return false;
}

/** A mod folder this package installed (its qfmt.js carries the mark). */
export function isOurMod(dir) {
  try { return fs.readFileSync(path.join(dir, "qfmt.js"), "utf8").includes(MARK); } catch { return false; }
}

/** A collector home this package created, or one that is missing or empty. */
export function isOurHome(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return e.code === "ENOENT"; }
  if (!names.filter((n) => n !== ".DS_Store").length) return true;
  return readJson(path.join(dir, "install.json"))?.package === PACKAGE;
}

/** Every node in a layout tree, with its parent: [{node, parent, index}]. */
export function nodes(layout) {
  const out = [];
  (function walk(n, parent, index) {
    if (!n || typeof n !== "object") return;
    out.push({ node: n, parent, index });
    (n.children ?? []).forEach((c, i) => walk(c, n, i));
    (n.floating ?? []).forEach((f) => walk(f, null, -1));
  })(layout, null, -1);
  return out;
}

/** Does any block in this layout show one of our mods? */
export const references = (layout) => nodes(layout).some(({ node }) => MODS.includes(node.content?.mod));

/**
 * What patching this layout would do: {ok, change, reason}. Mutates nothing.
 * Wanted: a block "tabs" inside a column, with a fixed height.
 */
export function planPatch(layout) {
  const all = nodes(layout);
  const ours = all.find(({ node }) => node.id === ROW);
  if (ours) {
    const ok = ours.node.type === "row" && ours.node.children?.some((c) => c.id === BLOCK && c.content?.mod === BADGE) && ours.node.children?.some((c) => c.id === TABS);
    return ok ? { ok: true, change: false } : { ok: false, reason: `it has a node "${ROW}" this package did not make` };
  }
  if (all.some(({ node }) => node.id === BLOCK)) return { ok: false, reason: `it already has a node with id "${BLOCK}"` };
  const tabs = all.filter(({ node }) => node.id === TABS);
  if (tabs.length !== 1) return { ok: false, reason: `it has ${tabs.length ? "several" : "no"} "${TABS}" node${tabs.length ? "s" : ""}` };
  const { node, parent } = tabs[0];
  if (node.type !== "block") return { ok: false, reason: `its "${TABS}" node is not a block` };
  if (!parent || parent.type !== "column") return { ok: false, reason: `its "${TABS}" block is not in a column` };
  if (!Number.isFinite(node.size?.px)) return { ok: false, reason: `its "${TABS}" block has no fixed height` };
  return { ok: true, change: true };
}

/** Applies the patch in place; returns true when it changed the layout. */
export function applyPatch(layout) {
  const p = planPatch(layout);
  if (!p.ok || !p.change) return false;
  const { node: tabs, parent, index } = nodes(layout).find(({ node }) => node.id === TABS);
  const { size, min, max, ...rest } = tabs;
  const row = {
    id: ROW, type: "row", size, ...(min != null ? { min } : {}), ...(max != null ? { max } : {}), resizable: false,
    children: [
      { ...rest },
      { id: BLOCK, type: "block", content: { mod: BADGE }, size: { px: BADGE_PX }, ...(tabs.window_drag ? { window_drag: true } : {}) },
    ],
  };
  parent.children[index] = row;
  return true;
}

/** Undoes applyPatch while the row is still as it made it; else only drops our block. Returns what it did. */
export function revertPatch(layout) {
  const hit = nodes(layout).find(({ node }) => node.id === ROW);
  if (hit && hit.parent && hit.node.type === "row") {
    const kids = hit.node.children ?? [];
    const tabs = kids.find((c) => c.id === TABS);
    const others = kids.filter((c) => c.id !== TABS && !(c.id === BLOCK && c.content?.mod === BADGE));
    if (tabs && !others.length) {
      const { size, min, max } = hit.node;
      const sized = { size, ...(min != null ? { min } : {}), ...(max != null ? { max } : {}) };
      // Put the size back where Herdr's layouts keep it (after content), so the
      // file reads as it did before install.
      const after = "content" in tabs ? "content" : "type";
      const back = {};
      for (const [k, v] of Object.entries(tabs)) { back[k] = v; if (k === after) Object.assign(back, sized); }
      hit.parent.children[hit.index] = Object.assign(back, sized);
      return "restored";
    }
  }
  let removed = false;
  for (const { node } of nodes(layout)) {
    if (Array.isArray(node.children)) {
      const before = node.children.length;
      node.children = node.children.filter((c) => !(c.id === BLOCK && c.content?.mod === BADGE));
      if (node.children.length !== before) removed = true;
    }
  }
  return removed ? "removed" : "none";
}

export function layoutNames(P) {
  try { return fs.readdirSync(P.layouts).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)); } catch { return []; }
}
