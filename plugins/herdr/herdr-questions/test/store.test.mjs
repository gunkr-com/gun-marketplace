// The store: atomic owner-only writes, a lock that serialises writers, and a
// lock that is taken over only from a dead owner.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { statePaths, withState, readState } from "../lib/store.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-store-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const storeUrl = new URL("../lib/store.mjs", import.meta.url).href;

test("writes are owner-only and the lock is released", () => {
  const P = statePaths(path.join(dir, "a"));
  withState(P, (s) => { s.questions.x = { key: "x" }; });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(P.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(P.state).mode & 0o777, 0o700);
  }
  assert.ok(!fs.existsSync(P.lock));
  assert.ok(readState(P.file).questions.x);
});

test("parallel writers never lose an update", async () => {
  const P = statePaths(path.join(dir, "b"));
  const script = `import { statePaths, withState } from ${JSON.stringify(storeUrl)};
const P = statePaths(${JSON.stringify(P.home)});
for (let i = 0; i < 25; i++) withState(P, (s) => { s.files.n = { count: (s.files.n?.count ?? 0) + 1 }; });`;
  const run = () => new Promise((res, rej) => { const c = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }); c.on("exit", (code) => (code === 0 ? res() : rej(new Error(`exit ${code}`)))); });
  await Promise.all([run(), run(), run(), run()]);
  assert.equal(readState(P.file).files.n.count, 100);
});

test("a dead owner's lock is taken over; a live owner's never is", () => {
  const P = statePaths(path.join(dir, "c"));
  fs.mkdirSync(P.lock, { recursive: true });
  fs.writeFileSync(path.join(P.lock, "owner.json"), JSON.stringify({ pid: 2 ** 22 + 12345, token: "dead", at: 0 }));
  withState(P, (s) => { s.files.ok = { offset: 1 }; });
  assert.equal(readState(P.file).files.ok.offset, 1);
  fs.mkdirSync(P.lock);
  fs.writeFileSync(path.join(P.lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "live", at: 0 }));
  assert.throws(() => withState(P, () => {}, { waitMs: 200 }), (e) => e.code === "EBUSY");
  assert.equal(JSON.parse(fs.readFileSync(path.join(P.lock, "owner.json"), "utf8")).token, "live", "the live owner's lock is untouched");
  fs.rmSync(P.lock, { recursive: true });
});

test("a damaged store is kept aside, not silently overwritten", () => {
  const P = statePaths(path.join(dir, "d"));
  fs.mkdirSync(P.state, { recursive: true });
  fs.writeFileSync(P.file, "{ not json");
  assert.deepEqual(readState(P.file).questions, {});
  assert.ok(fs.readdirSync(P.state).some((n) => n.startsWith("questions.json.corrupt-")));
});
