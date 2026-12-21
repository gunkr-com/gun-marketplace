#!/usr/bin/env node
// Install or update herdr-questions: the collector into <Herdr home>/questions,
// the two mods into <Herdr home>/mods, and in one personal layout the tab bar
// block ("tabs") wrapped in a row with a narrow "questions" block on its right.
//
//   node install.mjs [--language en|ko] [--layout <name> | --no-layout]
//
// Without --layout it patches the selected layout when that is a personal one.
// It never switches layouts and never touches focus, spaces, tabs or panes:
// Herdr reloads an edited layout file in place. Everything is checked before the
// first write; a failed check changes nothing. Re-running it updates in place and
// keeps the question store. --language is saved; an update keeps the saved one.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  VERSION, MIN_NODE, PACKAGE, MODS, LANGUAGES, paths, supportedPlatform, readJson, writeAtomic, sha256, layoutFile, validLayoutName, layoutText,
  findHerdrApp, findHcBin, stableNode, nodeMajor, herdr, selectedLayout, isShippedLayout, isOurMod, isOurHome, planPatch, applyPatch,
} from "./lib/setup.mjs";

const repo = path.dirname(fileURLToPath(import.meta.url));
const log = (m) => process.stdout.write(`${m}\n`);
function fail(msg, hint) {
  process.stderr.write(`herdr-questions install: ${msg}\n${hint ? `  ${hint}\n` : ""}Nothing was changed.\n`);
  process.exit(1);
}

// ---- options ----------------------------------------------------------------
const opts = { layout: null, noLayout: false, language: null };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const value = () => { const v = argv[++i]; if (!v || v.startsWith("--")) fail(`${a} needs a value`); return v; };
  if (a === "--layout") opts.layout = value();
  else if (a === "--no-layout") opts.noLayout = true;
  else if (a === "--language") opts.language = value();
  else if (a.startsWith("--language=")) opts.language = a.slice(11);
  else fail(`unknown option ${a}`, "options: --language en|ko, --layout <name> | --no-layout");
}
if (opts.layout && opts.noLayout) fail("use only one of --layout and --no-layout");
if (opts.layout != null && !validLayoutName(opts.layout)) fail(`"${opts.layout}" is not a layout name`, "Use the file name without .json, e.g. my-layout.");
if (opts.language != null && !LANGUAGES.includes(opts.language)) fail(`unsupported language "${opts.language}"`, "Use en or ko.");

// ---- 1. Checks (no writes) --------------------------------------------------
if (!supportedPlatform()) fail(`unsupported platform ${process.platform}`, "herdr-questions supports macOS and Linux (it reads which files a Codex process has open).");
if (Number(process.versions.node.split(".")[0]) < MIN_NODE) fail(`Node.js ${process.versions.node} is too old`, `Run it with Node.js ${MIN_NODE} or newer.`);
const P = paths();
if (!fs.existsSync(P.mods) || !fs.existsSync(P.layouts)) fail(`Herdr home not found at ${P.app}`, "Open Herdr once, or set HERDR_APP_HOME to its home folder.");
const hrd = findHerdrApp();
if (!hrd) fail("herdr-app not found", "Install Herdr, put herdr-app on PATH, or set HERDR_APP_BIN.");
const hc = findHcBin();
if (!hc) fail("hc (herdr-core) not found", "Install herdr-core, put hc on PATH, or set HERDR_QUESTIONS_HC.");
const node = stableNode();
const nm = nodeMajor(node);
if (nm == null || nm < MIN_NODE) fail(`the Node.js Herdr will run (${node}) is missing or older than ${MIN_NODE}`, "Set HERDR_QUESTIONS_NODE to a stable Node.js path.");
for (const m of MODS) {
  const dir = path.join(P.mods, m);
  if (fs.existsSync(dir) && !isOurMod(dir)) fail(`${dir} exists and was not installed by herdr-questions`, "Rename or remove that mod first.");
}
if (!isOurHome(P.home)) fail(`${P.home} exists and was not created by herdr-questions`, "Move it away, or set HERDR_QUESTIONS_HOME to another folder.");
const info = readJson(P.info, {}) ?? {};
const language = opts.language ?? (LANGUAGES.includes(info.language) ? info.language : "en");
const records = { ...(info.layouts ?? {}) };

let plan = null, note = null;
if (!opts.noLayout) {
  const name = opts.layout ?? selectedLayout(P);
  const explicit = Boolean(opts.layout);
  const skip = (msg, hint) => { if (explicit) fail(msg, hint); note = `layout: ${msg}; not changed. ${hint}`; };
  if (!name) skip("no selected layout found", "Pass --layout <name>.");
  else if (isShippedLayout(P, name)) skip(`layout ${name} is one of Herdr's own (replaced on every start)`, `Make a personal copy first: herdr-app do layout.clone '{"name":"${name}","as":"my-layout"}' (it switches to the copy), then pass --layout my-layout.`);
  else {
    const file = layoutFile(P, name);
    const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    let lay = null;
    try { lay = original == null ? null : JSON.parse(original); } catch {}
    if (!lay) skip(`layout ${name} not found or not valid JSON at ${file}`, "Check the name (herdr-app status shows the shown layout).");
    else {
      const p = planPatch(lay);
      if (!p.ok) skip(`layout ${name} cannot be patched: ${p.reason}`, "It needs one block with id \"tabs\" (fixed height) inside a column.");
      else plan = { name, file, layout: lay, change: p.change, original };
    }
  }
}

// Stage the mods with the paths filled in, and let herdr-app check them.
const GENERATED = new Set(["gpui-kit.d.ts", "jsconfig.json"]);
const sub = (s) => s.replaceAll("@NODE@", node).replaceAll("@QHOME@", P.home).replaceAll("@LANG@", language);
function copyTree(from, to, transform) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (GENERATED.has(e.name)) continue;
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyTree(a, b, transform);
    else fs.writeFileSync(b, transform ? transform(fs.readFileSync(a, "utf8")) : fs.readFileSync(a), { mode: fs.statSync(a).mode & 0o777 });
  }
}
const stage = fs.mkdtempSync(path.join(P.app, ".herdr-questions-stage-"));
const cleanStage = () => fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5 });
for (const m of MODS) {
  const dst = path.join(stage, m);
  copyTree(path.join(repo, "mod", m), dst);
  copyTree(path.join(repo, "mod", "shared"), dst, sub);
  const r = herdr(hrd, ["check", dst]);
  if (!r.ok) { cleanStage(); fail(`herdr-app check failed for ${m}`, r.out.split("\n").slice(0, 6).join("\n  ")); }
}
// The collector: bin + lib, with a package.json so Node reads them as modules.
const coll = path.join(stage, "collector");
copyTree(path.join(repo, "bin"), path.join(coll, "bin"));
fs.mkdirSync(path.join(coll, "lib"), { recursive: true });
for (const f of ["rollout.mjs", "store.mjs", "discover.mjs", "collect.mjs", "send.mjs"]) fs.copyFileSync(path.join(repo, "lib", f), path.join(coll, "lib", f));
fs.writeFileSync(path.join(coll, "package.json"), '{ "type": "module", "private": true }\n');

// ---- 2. Apply ---------------------------------------------------------------
// Every change is undone if a later one fails.
const undo = [];
const lines = [];
try {
  if (!fs.existsSync(P.home)) { fs.mkdirSync(P.home, { mode: 0o700 }); undo.push(() => fs.rmSync(P.home, { recursive: true, force: true })); }
  fs.chmodSync(P.home, 0o700);
  for (const part of ["bin", "lib"]) {
    const dst = path.join(P.home, part), old = path.join(stage, `${part}.old`);
    if (fs.existsSync(dst)) { fs.renameSync(dst, old); undo.push(() => { fs.rmSync(dst, { recursive: true, force: true }); fs.renameSync(old, dst); }); }
    else undo.push(() => fs.rmSync(dst, { recursive: true, force: true }));
    fs.renameSync(path.join(coll, part), dst);
  }
  fs.copyFileSync(path.join(coll, "package.json"), path.join(P.home, "package.json"));
  lines.push(`collector -> ${P.home}`);

  for (const m of MODS) {
    const dst = path.join(P.mods, m), old = path.join(stage, `${m}.old`);
    if (fs.existsSync(dst)) { fs.renameSync(dst, old); undo.push(() => { fs.rmSync(dst, { recursive: true, force: true }); fs.renameSync(old, dst); }); }
    else undo.push(() => fs.rmSync(dst, { recursive: true, force: true }));
    fs.renameSync(path.join(stage, m), dst);
    lines.push(`mod -> ${dst}`);
  }

  if (plan) {
    const rec = { ...(records[plan.name] ?? {}) };
    if (plan.change) {
      fs.mkdirSync(P.backups, { recursive: true, mode: 0o700 });
      const backup = path.join(P.backups, `${plan.name}.json.${new Date().toISOString().replace(/[:.]/g, "-")}`);
      fs.writeFileSync(backup, plan.original, { flag: "wx", mode: 0o600 });
      undo.push(() => fs.rmSync(backup, { force: true }));
      applyPatch(plan.layout);
      const text = layoutText(plan.layout);
      writeAtomic(plan.file, text);
      undo.push(() => writeAtomic(plan.file, plan.original));
      Object.assign(rec, { backup, patched_sha256: sha256(text) });
      lines.push(`layout ${plan.name}: tab bar row + "questions" badge (backup ${backup})`);
    } else lines.push(`layout ${plan.name}: already shows the questions badge`);
    records[plan.name] = rec;
  }

  writeAtomic(P.info, JSON.stringify({ package: PACKAGE, version: VERSION, language, node, hc, herdr_app: hrd, layouts: records, installed_at: new Date().toISOString() }, null, 2) + "\n", 0o600);
} catch (e) {
  const left = [];
  for (const f of undo.reverse()) try { f(); } catch (u) { left.push(u.message); }
  process.stderr.write(`herdr-questions install: failed while applying (${e.message}).\n`);
  if (left.length) process.stderr.write(`  Could not undo everything (${left.join("; ")}). Kept ${stage} for recovery.\n`);
  else { cleanStage(); process.stderr.write("  Everything was put back as it was. Fix the cause and run install.mjs again.\n"); }
  process.exit(1);
}
cleanStage();
for (const l of lines) log(l);
if (note) log(note);
log(`language ${language} (change with: node install.mjs --language ${language === "en" ? "ko" : "en"})`);
log(`herdr-questions ${VERSION} installed`);
