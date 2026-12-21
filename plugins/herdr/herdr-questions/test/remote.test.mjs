import test from "node:test";
import assert from "node:assert/strict";
import { mergeRemote, dispatchRemote } from "../lib/remote.mjs";

const local = { schema: 1, discovery: "ok", open: 1, oldest_at: 20, pending: 0, failed: 0 };
const mac = { id: "mac-id", name: "example-mac", state: "connected" };
const remote = { schema: 1, discovery: "ok", open: 2, oldest_at: 10, pending: 1, failed: 1 };
const question = { key: "question:#0", asked_at: 10, status: "open", project: "project", session: { terminal: "t1", where: "workspace", state: "live" } };

function mock(machines, result) {
  const calls = [];
  const run = (hc, args, options) => {
    calls.push({ hc, args, input: options.input });
    if (args[0] === "machine") return { machines };
    return result;
  };
  return { run, calls };
}

test("remote counts combine without requesting question text", async () => {
  const { run, calls } = mock([mac], remote);
  const view = await mergeRemote(local, { hc: "hc", run });
  assert.equal(view.open, 3);
  assert.equal(view.oldest_at, 10);
  assert.equal(view.pending, 1);
  assert.equal(view.failed, 1);
  assert.equal(view.discovery, "ok");
  assert.equal(view.questions, undefined);
  assert.deepEqual(JSON.parse(calls[1].input), { command: "count", args: [] });
  assert.deepEqual(calls[1].args.slice(0, 3), ["exec", "--on", "example-mac"]);
  assert.equal(local.open, 1);
});

test("remote snapshot namespaces each machine's question and terminal", async () => {
  const { run, calls } = mock([mac], { ...remote, questions: [question] });
  const view = await mergeRemote({ ...local, questions: [question] }, { hc: "hc", run });
  assert.equal(view.questions.length, 2);
  assert.equal(view.questions[0].key, question.key);
  const q = view.questions[1];
  assert.notEqual(q.key, question.key);
  assert.equal(q.machine, "example-mac");
  assert.equal(q.session.terminal, "example-mac/t1");
  assert.equal(q.session.where, "example-mac · workspace");
  assert.deepEqual(JSON.parse(calls[1].input), { command: "snapshot", args: [] });
  assert.equal(question.session.terminal, "t1");
});

test("namespaced answer uses stable machine ID and passes raw text as JSON stdin", async () => {
  const source = mock([mac], { ...remote, questions: [question] });
  const view = await mergeRemote({ ...local, questions: [] }, { hc: "hc", run: source.run });
  const renamed = { ...mac, name: "renamed-mac" };
  const response = { ok: true, code: "delivered" };
  const { run, calls } = mock([renamed], response);
  const text = '"quote"; $() \\n\n한글';
  assert.deepEqual(dispatchRemote({ hc: "hc", cmd: "answer", key: view.questions[0].key, text, afterCheck: true, run }), response);
  assert.deepEqual(calls[1].args.slice(0, 3), ["exec", "--on", "renamed-mac"]);
  assert.deepEqual(JSON.parse(calls[1].input), { command: "answer", args: [question.key, text, "--after-check"] });
  assert.ok(calls[1].args.every(a => !a.includes(text)));
  assert.equal(dispatchRemote({ hc: "hc", cmd: "answer", key: question.key, text, run }), null);
});

test("remote dismiss and restore route to the same machine", () => {
  const key = "remote:mac-id:question%3A%230";
  for (const cmd of ["dismiss", "restore"]) {
    const { run, calls } = mock([mac], { ok: true, code: cmd });
    assert.equal(dispatchRemote({ hc: "hc", cmd, key, run }).ok, true);
    assert.deepEqual(JSON.parse(calls[1].input), { command: cmd, args: [question.key] });
  }
});

test("disconnected, missing and ambiguous collectors preserve the local view", async () => {
  for (const { machines, result } of [
    { machines: [{ ...mac, state: "offline" }], result: remote },
    { machines: [mac], result: null },
    { machines: [mac], result: { remote_error: "not_installed" } },
    { machines: [mac], result: { remote_error: "update_required" } },
    { machines: [mac, { ...mac, name: "duplicate" }], result: remote },
  ]) {
    const { run } = mock(machines, result);
    const view = await mergeRemote(local, { hc: "hc", run });
    assert.equal(view.open, 1);
    assert.equal(view.discovery, "unavailable");
    if (result?.remote_error) assert.equal(view.remote_sources[0].state, result.remote_error);
  }
  assert.equal((await mergeRemote(local, { hc: "hc", run: () => null })).discovery, "unavailable");
});

test("a slow collector does not delay starting another remote collector", async () => {
  const other = { id: "second-id", name: "example-other", state: "connected" };
  const queries = [];
  const finish = [];
  const run = (_hc, args) => {
    if (args[0] === "machine") return { machines: [mac, other] };
    queries.push(args[2]);
    return new Promise((resolve) => finish.push(resolve));
  };
  const pending = mergeRemote(local, { hc: "hc", run });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(queries, [mac.name, other.name]);
  finish.forEach((resolve) => resolve(remote));
  assert.equal((await pending).open, 5);
});

test("a remote answer is uncertain if the operation has started but the response is lost", () => {
  const args = { hc: "hc", cmd: "answer", key: "remote:mac-id:question%3A%230", text: "yes" };
  const failure = mock([mac], null);
  assert.deepEqual(dispatchRemote({ ...args, run: failure.run }), { ok: false, code: "uncertain" });
  const offline = mock([{ ...mac, state: "offline" }], null);
  assert.deepEqual(dispatchRemote({ ...args, run: offline.run }), { ok: false, code: "unknown" });
  assert.equal(offline.calls.length, 1);
  const old = mock([mac], { remote_error: "update_required" });
  assert.deepEqual(dispatchRemote({ ...args, run: old.run }), { ok: false, code: "unknown" });
});
