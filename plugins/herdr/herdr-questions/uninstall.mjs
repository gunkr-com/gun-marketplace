#!/usr/bin/env node
// Undo install.mjs. In each layout install.mjs recorded, the tab bar row goes
// back to the plain "tabs" block (only while the row is still as install.mjs
// made it; otherwise just the "questions" block is taken out). The mods and the
// collector home, with its question store, are removed only when no layout
// still shows the badge. Never switches layouts.
//   node uninstall.mjs [--keep-state]      --keep-state keeps <home>/state (the question store)
import fs from "node:fs";
import path from "node:path";
import { PACKAGE, MODS, paths, readJson, writeAtomic, layoutFile, isOurMod, references, revertPatch, layoutText, layoutNames } from "./lib/setup.mjs";

const extra = process.argv.slice(2).filter((a) => a !== "--keep-state");
if (extra.length) { process.stderr.write(`herdr-questions uninstall: unknown option ${extra[0]}\n`); process.exit(1); }
const keepState = process.argv.includes("--keep-state");
const P = paths();
const log = (m) => process.stdout.write(`${m}\n`);
const warn = (m) => { process.stderr.write(`herdr-questions uninstall: ${m}\n`); process.exitCode = 1; };
let info = {};
if (fs.existsSync(P.home) && fs.readdirSync(P.home).length) {
  info = readJson(P.info);
  if (info?.package !== PACKAGE) { process.stderr.write(`herdr-questions uninstall: ${P.home} was not created by herdr-questions; nothing was changed.\n`); process.exit(1); }
}
let failed = false, restored = 0;
for (const name of Object.keys(info.layouts ?? {})) {
  const file = layoutFile(P, name);
  if (!fs.existsSync(file)) { log(`layout ${name}: not found; nothing to restore`); continue; }
  let lay;
  try { lay = JSON.parse(fs.readFileSync(file, "utf8")); } catch { warn(`layout ${name} is not valid JSON; left as is`); failed = true; continue; }
  const did = revertPatch(lay);
  if (did === "none") { log(`layout ${name}: no longer shows the badge; left as is`); continue; }
  try { writeAtomic(file, layoutText(lay)); } catch (e) { warn(`layout ${name} NOT restored (${e.message})`); failed = true; continue; }
  restored++;
  log(`layout ${name}: ${did === "restored" ? "tab bar restored" : "questions block removed (the row was changed since install, so it stays)"}`);
}
const leftover = [], unreadable = [];
for (const n of layoutNames(P)) {
  const lay = readJson(layoutFile(P, n));
  if (!lay) unreadable.push(n); else if (references(lay)) leftover.push(n);
}
if (failed || leftover.length || unreadable.length) {
  if (leftover.length) warn(`kept the mods: still shown by layout ${leftover.join(", ")} (not changed by install.mjs). Take those blocks out, then run uninstall.mjs again.`);
  if (unreadable.length) warn(`kept the mods: layout ${unreadable.join(", ")} could not be read, so it may still show them. Fix it, then run uninstall.mjs again.`);
  if (failed && !leftover.length && !unreadable.length) warn("kept the mods: a recorded layout was not restored (see above).");
} else {
  if (restored) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); // let Herdr reload the layouts first
  for (const m of MODS) {
    const dir = path.join(P.mods, m);
    if (!fs.existsSync(dir)) continue;
    if (!isOurMod(dir)) { log(`mod ${m}: not herdr-questions'; left as is`); continue; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    log(`mod ${m} removed`);
  }
  if (fs.existsSync(P.home)) {
    if (keepState) {
      for (const n of fs.readdirSync(P.home)) if (n !== "state" && n !== "install.json") fs.rmSync(path.join(P.home, n), { recursive: true, force: true });
      // Keep an ownership marker so a later installation can reuse the saved questions.
      writeAtomic(P.info, JSON.stringify({ package: PACKAGE, version: info.version, language: info.language, layouts: {}, state_only: true }, null, 2) + "\n", 0o600);
      log(`${P.home} removed except state/ (the question store) and its ownership marker`);
    } else {
      fs.rmSync(P.home, { recursive: true, force: true, maxRetries: 5 });
      log(`${P.home} removed (with the question store)`);
    }
  }
}
