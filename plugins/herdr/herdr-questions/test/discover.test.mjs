import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { isCodexTerminal, openRollouts, parseWindowsRollouts } from "../lib/discover.mjs";

test("Windows Codex foreground process may have an .exe name and a full path", () => {
  assert.equal(isCodexTerminal({ foreground: { pid: 10, name: "codex.exe" } }), true);
  assert.equal(isCodexTerminal({ foreground: { pid: 10, argv: ["C:\\Program Files\\Codex\\Codex.exe"] } }), true);
  assert.equal(isCodexTerminal({ foreground: { pid: 10, name: "powershell.exe" } }), false);
});

test("Windows helper result must be complete and exact", () => {
  const p1 = "C:\\Users\\Example\\.codex\\sessions\\rollout-1.jsonl";
  const p2 = "C:\\Users\\Example\\.codex\\sessions\\rollout-2.jsonl";
  const expected = new Map([[1, []], [2, []]]);
  const valid = parseWindowsRollouts(JSON.stringify([{ pid: 1, files: [p1, p2] }, { pid: 2, files: [] }]), expected);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.map, new Map([[1, [p1, p2]], [2, []]]));
  for (const bad of [
    "not json",
    JSON.stringify([{ pid: 1, files: [p1] }]),
    JSON.stringify([{ pid: 1, files: [p1] }, { pid: 1, files: [] }]),
    JSON.stringify([{ pid: 1, files: ["relative/rollout-1.jsonl"] }, { pid: 2, files: [] }]),
    JSON.stringify([{ pid: 1, files: ["C:\\not-a-rollout.jsonl"] }, { pid: 2, files: [] }]),
  ]) assert.equal(parseWindowsRollouts(bad, expected).ok, false);
});

test("Restart Manager distinguishes synthetic files held by two different processes", { skip: process.platform !== "win32", timeout: 35_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq sessions "));
  const a = path.join(dir, "rollout-a.jsonl");
  const b = path.join(dir, "rollout-b.jsonl");
  const c = path.join(dir, "rollout-closed.jsonl");
  const other = path.join(dir, "unrelated.jsonl");
  for (const f of [a, b, c, other]) fs.writeFileSync(f, "{}\n");
  const fd = fs.openSync(a, "a");
  const unrelated = fs.openSync(other, "a");
  const child = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'a'); console.log('ready'); process.stdin.resume()", b], { windowsHide: true });
  try {
    await once(child.stdout, "data");
    const r = openRollouts([process.pid, child.pid], { sessionsRoot: dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.map.get(process.pid), [fs.realpathSync.native(a)]);
    assert.deepEqual(r.map.get(child.pid), [fs.realpathSync.native(b)]);
    const missing = openRollouts([process.pid], { sessionsRoot: path.join(dir, "missing") });
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.map.get(process.pid), []);
  } finally {
    fs.closeSync(fd);
    fs.closeSync(unrelated);
    if (child.exitCode === null) {
      const closed = once(child, "exit");
      child.stdin.end();
      await closed;
    }
    for (const f of [a, b, c, other]) fs.unlinkSync(f);
    fs.rmdirSync(dir);
  }
});

test("Windows shell discovers an open rollout held by its Codex child", { skip: process.platform !== "win32", timeout: 35_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq codex tree "));
  const exe = path.join(dir, "codex.exe");
  const file = path.join(dir, "rollout-child.jsonl");
  fs.copyFileSync(process.execPath, exe);
  fs.writeFileSync(file, "{}\n");
  const child = spawn(exe, ["-e", "require('fs').openSync(process.argv[1], 'a'); console.log('ready'); process.stdin.resume()", file], { windowsHide: true });
  try {
    await once(child.stdout, "data");
    const r = openRollouts([process.pid], { sessionsRoot: dir, codexTrees: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.map.get(process.pid), [fs.realpathSync.native(file)]);
  } finally {
    if (child.exitCode === null) {
      const closed = once(child, "exit");
      child.stdin.end();
      await closed;
    }
    fs.unlinkSync(exe);
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
});
