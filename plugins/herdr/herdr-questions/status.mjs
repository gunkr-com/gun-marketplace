#!/usr/bin/env node
// What is installed, which layouts show the badge, and the question counts.
// Read-only (the count does one collection pass, which only reads transcripts);
// exits 1 when the mods are not installed.
//   node status.mjs [--json]
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { MODS, paths, readJson, layoutFile, selectedLayout, isOurMod, references, layoutNames, findHerdrApp, herdr } from "./lib/setup.mjs";

const P = paths();
const info = readJson(P.info, {}) ?? {};
const shows = (name) => { const lay = readJson(layoutFile(P, name)); return lay ? references(lay) : null; };
const hrd = (info.herdr_app && fs.existsSync(info.herdr_app) && info.herdr_app) || findHerdrApp();
let errors = null;
if (hrd) {
  const r = herdr(hrd, ["status"], 10_000);
  if (r.ok) try { errors = (JSON.parse(r.out).errors ?? []).filter((e) => MODS.some((m) => JSON.stringify(e).includes(m))); } catch {}
}
let counts = null;
const cli = path.join(P.home, "bin", "herdr-questions.mjs");
if (fs.existsSync(cli)) {
  const r = spawnSync(info.node || process.execPath, [cli, "count"], { encoding: "utf8", timeout: 100_000 });
  try { counts = JSON.parse(r.stdout); } catch {}
}
const out = {
  installed: MODS.every((m) => isOurMod(path.join(P.mods, m))),
  version: info.version ?? null,
  language: info.language ?? null,
  home: P.home,
  selected_layout: selectedLayout(P),
  layouts: Object.fromEntries(Object.keys(info.layouts ?? {}).map((n) => [n, { exists: fs.existsSync(layoutFile(P, n)), shows: shows(n) }])),
  other_layouts: layoutNames(P).filter((n) => !(n in (info.layouts ?? {})) && shows(n)),
  questions: counts ? { open: counts.open, pending: counts.pending, failed: counts.failed, discovery: counts.discovery } : null,
  remote_sources: counts?.remote_sources ?? [],
  herdr_errors: errors,
};
if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(out, null, 2) + "\n");
else {
  process.stdout.write([
    `installed:  ${out.installed ? `yes (${out.version ?? "unknown version"}, ${out.language ?? "en"})` : "no"}`,
    `selected:   ${out.selected_layout ?? "unknown"}`,
    ...Object.entries(out.layouts).map(([n, l]) => `layout:     ${n} ${!l.exists ? "missing" : l.shows === null ? "not valid JSON" : l.shows ? "shows the badge" : "no longer shows the badge"}`),
    ...out.other_layouts.map((n) => `layout:     ${n} shows the badge (not changed by install.mjs)`),
    `questions:  ${out.questions ? `${out.questions.open} open, ${out.questions.pending} pending, ${out.questions.failed} not delivered (sessions: ${out.questions.discovery})` : "collector did not answer"}`,
    `herdr:      ${errors == null ? "no window answered" : errors.length ? `errors: ${errors.map((e) => JSON.stringify(e)).join("; ")}` : "no errors for these mods"}`,
  ].join("\n") + "\n");
}
if (!out.installed) process.exitCode = 1;
