// install / status / uninstall against a temporary Herdr home with stub herdr-app
// and hc. No running Herdr and no real layouts: the layout below only has the
// shape of a personal copy of Herdr's main layout with a status bar.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { planPatch, applyPatch, revertPatch, references } from "../lib/setup.mjs";
import { stubExecutable } from "./stub-executable.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hq-setup-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const LAYOUT = {
  id: "root", cloned_from: { name: "main", version: "0.1.15" }, type: "row",
  children: [
    { id: "sidebar", type: "column", size: { px: 268 }, children: [{ id: "spaces", type: "block", content: { mod: "spaces" } }] },
    { id: "work", type: "column", resizable: false, children: [
      { id: "tabs", type: "block", content: { mod: "tabs" }, size: { px: 42 }, window_drag: true },
      { id: "work-body", type: "row", children: [{ id: "main", type: "block", content: { tab: "active" } }] },
      { id: "status", type: "block", content: { mod: "some-status-bar" }, size: { px: 28 } },
    ] },
  ],
};
const clone = (x) => JSON.parse(JSON.stringify(x));

test("patch puts the badge beside the tabs and keeps the height; revert restores the tree", () => {
  const lay = clone(LAYOUT);
  assert.equal(planPatch(lay).ok, true);
  assert.equal(applyPatch(lay), true);
  const row = lay.children[1].children[0];
  assert.equal(row.id, "questions-top");
  assert.deepEqual(row.size, { px: 42 });
  assert.deepEqual(row.children.map((c) => c.id), ["tabs", "questions"]);
  assert.equal(row.children[0].size, undefined, "tabs take the rest of the row");
  assert.equal(row.children[1].content.mod, "herdr-questions-badge");
  assert.equal(lay.children[1].children[2].content.mod, "some-status-bar", "the status bar is untouched");
  assert.ok(references(lay));
  assert.equal(revertPatch(lay), "restored");
  assert.deepEqual(lay, LAYOUT);
  assert.equal(revertPatch(lay), "none");
});

test("a layout without a sized tabs block in a column is refused", () => {
  const lay = clone(LAYOUT);
  delete lay.children[1].children[0].size;
  assert.equal(planPatch(lay).ok, false);
  const none = { id: "root", type: "row", children: [{ id: "x", type: "block", content: { mod: "y" } }] };
  assert.equal(planPatch(none).ok, false);
});

// Stubs: herdr-app answers check/status and refuses anything else; hc is never
// run by the installer (only located).
const bin = path.join(tmp, "bin");
fs.mkdirSync(bin);
const CALLS = path.join(tmp, "calls.log");
const appBin = stubExecutable(bin, "herdr-app", `
const fs = require("node:fs");
const path = require("node:path");
const [cmd, dir] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(CALLS)}, process.argv.slice(2).join(" ") + "\\n");
if (cmd === "check") process.exit(["main.js", "qfmt.js", "mod.json"].every(name => fs.existsSync(path.join(dir, name))) ? 0 : 1);
if (cmd === "status") { console.log(JSON.stringify({ layout: "mine", errors: [] })); process.exit(0); }
process.exit(1);
`);
const failedAppBin = stubExecutable(bin, "herdr-app-failed", `console.error("Error: stub check failed"); process.exit(1);`);
const hcBin = stubExecutable(bin, "hc", `require("node:fs").appendFileSync(${JSON.stringify(CALLS)}, "hc " + process.argv.slice(2).join(" ") + "\\n"); process.exit(1);`);

function home(name) {
  const app = path.join(tmp, name);
  fs.mkdirSync(path.join(app, "mods"), { recursive: true });
  fs.mkdirSync(path.join(app, "layouts"));
  fs.writeFileSync(path.join(app, "layouts", "mine.json"), JSON.stringify(LAYOUT, null, 2));
  fs.writeFileSync(path.join(app, "layouts", "main.json"), JSON.stringify({ id: "root", type: "row", children: [] }));
  fs.writeFileSync(path.join(app, "shared.json"), JSON.stringify({ layout: "mine" }));
  return app;
}
const run = (app, script, args = [], appExecutable = appBin) => spawnSync(process.execPath, [path.join(repo, script), ...args], {
  encoding: "utf8",
  env: { ...process.env, HERDR_APP_HOME: app, HERDR_APP_BIN: appExecutable, HERDR_QUESTIONS_HC: hcBin, HERDR_QUESTIONS_NODE: process.execPath, HERDR_QUESTIONS_HOME: "", CODEX_HOME: path.join(tmp, "no-codex") },
});

test("install, status and uninstall round trip", async () => {
  const app = home("h1 with space 한글");
  const before = fs.readFileSync(path.join(app, "layouts", "mine.json"), "utf8");
  const r = run(app, "install.mjs", ["--language", "ko"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const m of ["herdr-questions-badge", "herdr-questions-detail"]) {
    const qf = fs.readFileSync(path.join(app, "mods", m, "qfmt.js"), "utf8");
    assert.ok(!qf.includes("@NODE@") && !qf.includes("@QHOME@") && !qf.includes("@LANG@"), "placeholders filled");
    const config = await import(`data:text/javascript;base64,${Buffer.from(qf).toString("base64")}`);
    assert.equal(config.LANG, "ko");
    assert.equal(config.NODE, process.execPath);
    assert.equal(path.normalize(config.CLI), path.join(app, "questions", "bin", "herdr-questions.mjs"));
  }
  const q = path.join(app, "questions");
  if (process.platform !== "win32") assert.equal(fs.statSync(q).mode & 0o777, 0o700);
  const info = JSON.parse(fs.readFileSync(path.join(q, "install.json"), "utf8"));
  assert.equal(info.package, "herdr-questions");
  assert.deepEqual(Object.keys(info.layouts), ["mine"]);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(q, "install.json")).mode & 0o777, 0o600);
  const lay = JSON.parse(fs.readFileSync(path.join(app, "layouts", "mine.json"), "utf8"));
  assert.ok(references(lay));
  assert.equal(fs.readFileSync(path.join(app, "layouts", "main.json"), "utf8").includes("questions"), false, "Herdr's own layouts are never edited");
  const calls = fs.readFileSync(CALLS, "utf8");
  assert.ok(!/^(do|switch|reload|open)/m.test(calls) && !/^hc /m.test(calls), "never asks the window or hc to do anything");

  assert.equal(run(app, "install.mjs", ["--language", "ko"]).status, 0, "running it again is fine");

  const s = run(app, "status.mjs", ["--json"]);
  assert.equal(s.status, 0, s.stderr);
  const st = JSON.parse(s.stdout);
  assert.equal(st.installed, true);
  assert.equal(st.layouts.mine.shows, true);
  assert.equal(st.questions.open, 0);

  const u = run(app, "uninstall.mjs");
  assert.equal(u.status, 0, u.stderr + u.stdout);
  assert.equal(fs.readFileSync(path.join(app, "layouts", "mine.json"), "utf8").replace(/\s/g, ""), before.replace(/\s/g, ""));
  assert.ok(!fs.existsSync(path.join(app, "mods", "herdr-questions-badge")));
  assert.ok(!fs.existsSync(q));
  assert.equal(run(app, "status.mjs").status, 1);
});

test("a failed check changes nothing", () => {
  const app = home("h2");
  const before = fs.readFileSync(path.join(app, "layouts", "mine.json"), "utf8");
  const r = run(app, "install.mjs", [], failedAppBin);
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(path.join(app, "layouts", "mine.json"), "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.join(app, "mods")), []);
  assert.ok(!fs.existsSync(path.join(app, "questions")));
});

test("--no-layout installs the mods only; Herdr's own layouts are refused", () => {
  const app = home("h3");
  const r = run(app, "install.mjs", ["--no-layout"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(references(JSON.parse(fs.readFileSync(path.join(app, "layouts", "mine.json"), "utf8"))), false);
  const m = run(app, "install.mjs", ["--layout", "main"]);
  assert.match(m.stdout + m.stderr, /Herdr's own/);
});

test("uninstall keeps the mods while a layout it did not change still shows them", () => {
  const app = home("h4");
  assert.equal(run(app, "install.mjs").status, 0);
  const other = clone(LAYOUT);
  other.children[1].children.push({ id: "q2", type: "block", content: { mod: "herdr-questions-badge" } });
  fs.writeFileSync(path.join(app, "layouts", "other.json"), JSON.stringify(other));
  const u = run(app, "uninstall.mjs");
  assert.equal(u.status, 1);
  assert.match(u.stderr, /still shown by layout other/);
  assert.ok(fs.existsSync(path.join(app, "mods", "herdr-questions-badge")));
});


test("uninstall --keep-state allows reinstall with the same saved questions", () => {
  const app = home("h5");
  const q = path.join(app, "questions");
  assert.equal(run(app, "install.mjs", ["--language", "ko"]).status, 0);
  fs.mkdirSync(path.join(q, "state"), { recursive: true });
  const store = path.join(q, "state", "questions.json");
  const saved = JSON.stringify({ schema: 1, files: {}, questions: {}, resolved: {}, updated_at: 123 });
  fs.writeFileSync(store, saved);
  const u = run(app, "uninstall.mjs", ["--keep-state"]);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(run(app, "status.mjs").status, 1);
  assert.equal(fs.readFileSync(store, "utf8"), saved);
  const i = run(app, "install.mjs");
  assert.equal(i.status, 0, i.stderr);
  assert.equal(fs.readFileSync(store, "utf8"), saved);
  assert.equal(JSON.parse(fs.readFileSync(path.join(q, "install.json"), "utf8")).language, "ko");
});
