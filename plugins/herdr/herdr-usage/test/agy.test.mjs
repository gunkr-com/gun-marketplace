import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectAgy, parseAgyCredits, parseAgyQuota, agyFailure, runAgy, commandReader } from "../lib/sources/agy.mjs";
const response = (buckets) => ({ status: "SUCCESS", conversation_id: "", num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  command: { name: "usage", data: { groups: [{ buckets }] } } });

const credits = (n) => ({ status: "SUCCESS", conversation_id: "", num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  command: { name: "credits", data: { ...(n === undefined ? {} : { remaining_credits: n }), upgrade_uri: "https://example.com/upgrade" } } });
const quota = () => response([{ id: "gemini-weekly", remaining_fraction: 0.5 }]);

test("quota API keeps exact buckets including zero and actual observation", () => {
  const groups = parseAgyQuota(response([
    { id: "3p-5h", remaining_fraction: 1, reset_time: "2026-11-13T21:00:00Z" },
    { id: "gemini-weekly", remaining_fraction: 0 },
    { id: "gemini-argon-wtu-weekly", remaining_amount: 8 },
  ]), 123);
  assert.equal(groups[0].observed_at, 123);
  assert.equal(groups[0].windows[0].used_percent, 0);
  assert.equal(groups[0].windows[1].remaining_percent, 0);
  assert.equal(groups[0].windows[2].remaining_percent, null);
  assert.equal(groups[0].windows[2].remaining_amount, 8);
  assert.equal(groups[0].windows[2].label, "Argon 주간");
  assert.equal(groups[0].windows[0].observed_at, 123);
});

test("missing buckets never invent Gemini quota and malformed fractions are rejected", () => {
  assert.deepEqual(parseAgyQuota({}), []);
  assert.deepEqual(parseAgyQuota(response([null, { id: "../token" },
    { id: "gemini-weekly", remaining_fraction: "1" },
    { id: "gemini-5h", remaining_fraction: 2 }])), []);
});

test("only read-only command output is accepted, never an inference response", () => {
  const r = response([{ id: "gemini-weekly", remaining_fraction: 1 }]);
  assert.deepEqual(parseAgyQuota({ ...r, num_turns: 1 }), []);
  assert.deepEqual(parseAgyQuota({ ...r, conversation_id: "conversation" }), []);
  assert.deepEqual(parseAgyQuota({ ...r, usage: { input_tokens: 1 } }), []);
  assert.deepEqual(parseAgyQuota({ ...r, command: { name: "model", data: r.command.data } }), []);
});

test("rate limits honor backoff without producing a fresh quota", async () => {
  const r = await collectAgy({ platform: "win32", now: () => 100,
    read: async () => ({ error: "http_429", retry_seconds: 600 }) });
  assert.equal(r.status, "error");
  assert.equal(r.retry_until, 700);
  assert.deepEqual(r.groups, []);
});

test("expired login and missing helper fail honestly", async () => {
  assert.equal((await collectAgy({ platform: "win32", read: async () => ({ error: "http_401" }) })).status, "connect_needed");
  const r = await collectAgy({ platform: "win32", read: async () => { throw new Error("secret data"); } });
  assert.equal(r.status, "error");
  assert.equal(r.last_error, "quota_command_failed");
  assert.ok(!JSON.stringify(r).includes("secret data"));
});

test("reads quota without a conversation on the current platform", async () => {
  const reads = [];
  const r = await collectAgy({ now: () => 123, read: async (command) => {
    reads.push(command);
    return command === "/usage" ? response([{ id: "gemini-weekly", remaining_fraction: 0.5 }]) : credits(7);
  } });
  assert.deepEqual(reads, ["/usage", "/credits"]);
  assert.equal(r.status, "ok");
  assert.equal(r.groups[0].windows[0].remaining_percent, 50);
});

test("AI credits: a reported zero is a balance, anything unreadable is unavailable", () => {
  assert.deepEqual(parseAgyCredits(credits(1234)), { status: "ok", remaining: 1234 });
  assert.deepEqual(parseAgyCredits(credits(0)), { status: "ok", remaining: 0 });
  // The command answered without a usable number: not reported, which is not a zero balance.
  for (const bad of [credits(undefined), credits(null), credits("1234"), credits(-1)]) {
    assert.deepEqual(parseAgyCredits(bad), { status: "unavailable", reason: "not_reported" });
  }
  // Not the command's own answer.
  for (const bad of [{}, null,
    { ...credits(5), num_turns: 1 }, { ...credits(5), conversation_id: "c" }, { ...credits(5), usage: { output_tokens: 3 } },
    { ...credits(5), command: { name: "usage", data: { remaining_credits: 5 } } }]) {
    assert.deepEqual(parseAgyCredits(bad), { status: "unavailable", reason: "quota_command_invalid" });
  }
});

test("AI credits: a failed read never hides or fails the quota, and leaks nothing", async () => {
  const r = await collectAgy({ now: () => 123, read: async (command) => {
    if (command === "/credits") throw new Error("secret data");
    return quota();
  } });
  assert.equal(r.status, "ok");
  assert.equal(r.last_error, null);
  assert.equal(r.groups[0].windows[0].remaining_percent, 50);
  assert.deepEqual(r.groups[0].ai_credits, { status: "unavailable", reason: "quota_command_failed" });
  assert.ok(!JSON.stringify(r).includes("secret data"));
  const good = await collectAgy({ read: async (command) => command === "/usage" ? quota() : credits(1234) });
  assert.deepEqual(good.groups[0].ai_credits, { status: "ok", remaining: 1234 });
  assert.ok(!JSON.stringify(good).includes("example.com"), "only the number is kept");
});

test("AI credits: /credits is never sent unless /usage was answered as a command", async () => {
  for (const answer of [{ ...quota(), num_turns: 1 }, { status: "SUCCESS", response: "text" }, { error: "http_429" }, response([])]) {
    const sent = [];
    const r = await collectAgy({ read: async (command) => { sent.push(command); return answer; } });
    assert.deepEqual(sent, ["/usage"]);
    assert.notEqual(r.status, "ok");
  }
  const sent = [];
  await collectAgy({ read: async (command) => { sent.push(command); throw new Error("old cli"); } });
  assert.deepEqual(sent, ["/usage"]);
});

// ---- Time budget and retries ---------------------------------------------------
// A stand-in clock: each read "takes" what the script says, and waits move the clock too.
const slow = () => Object.assign(new Error("quota_timeout"), { transient: true });
async function scripted(steps) {
  let t = 0;
  const calls = [];
  const r = await collectAgy({ now: () => 500, clock: () => t, wait: async (ms) => { t += ms; },
    read: async (command, timeout) => {
      calls.push([command, timeout]);
      const step = steps.shift() ?? { ms: 0 };
      t += step.ms === "all" ? timeout : step.ms;
      if (step.fail) throw step.fail;
      return step.answer ?? (command === "/usage" ? quota() : credits(1));
    } });
  return { calls, r, elapsed: t };
}

test("budget: /usage gets 23 s and /credits 15 s, inside the mods' 45-second limit", async () => {
  const { calls, r } = await scripted([{ ms: 1500 }, { ms: 11_200 }]);
  assert.deepEqual(calls, [["/usage", 23_000], ["/credits", 15_000]]);
  assert.equal(r.status, "ok");
  assert.equal(r.transient, false);
  assert.deepEqual(r.groups[0].ai_credits, { status: "ok", remaining: 1 });
});

test("budget: every read ends by 40 s, even when each one runs out its time", async () => {
  // /usage is killed twice: nothing is left to wait for.
  const dead = await scripted([{ ms: "all", fail: slow() }, { ms: "all", fail: slow() }]);
  assert.deepEqual(dead.calls, [["/usage", 23_000], ["/usage", 16_000]]);
  assert.equal(dead.elapsed, 40_000);
  assert.equal(dead.r.status, "error");
  assert.equal(dead.r.last_error, "quota_timeout");
  assert.equal(dead.r.transient, true);
  // /usage answers on its second try; /credits gets what is left and no second try.
  const late = await scripted([{ ms: "all", fail: slow() }, { ms: 1500 }, { ms: "all", fail: slow() }]);
  assert.deepEqual(late.calls, [["/usage", 23_000], ["/usage", 16_000], ["/credits", 14_500]]);
  assert.equal(late.elapsed, 40_000);
  assert.equal(late.r.status, "ok");
  assert.deepEqual(late.r.groups[0].ai_credits, { status: "unavailable", reason: "quota_timeout" });
  // Out of time before /credits: the quota is returned without trying.
  const none = await scripted([{ ms: "all", fail: slow() }, { ms: 15_500 }]);
  assert.deepEqual(none.calls.map((c) => c[0]), ["/usage", "/usage"]);
  assert.equal(none.r.status, "ok");
  assert.deepEqual(none.r.groups[0].ai_credits, { status: "unavailable", reason: "quota_timeout" });
  assert.equal(none.r.transient, true, "read again on the next run");
});

test("retry: one more /usage try after a temporary failure, never a third", async () => {
  const once = await scripted([{ ms: 21_000, fail: Object.assign(new Error("quota_deadline_exceeded"), { transient: true }) }, { ms: 1400 }, { ms: 2000 }]);
  assert.deepEqual(once.calls, [["/usage", 23_000], ["/usage", 18_000], ["/credits", 15_000]]);
  assert.equal(once.r.status, "ok");
  assert.equal(once.r.last_error, null);
  const twice = await scripted([{ ms: 300, fail: slow() }, { ms: 300, fail: slow() }, { ms: 300 }]);
  assert.equal(twice.calls.length, 2);
  assert.equal(twice.r.status, "error");
  assert.equal(twice.r.transient, true);
});

test("retry: an error the answer names as a deadline or timeout is tried again", async () => {
  for (const error of ["deadline_exceeded", "quota_deadline_exceeded", "context deadline exceeded", "timeout", "timed_out", "DEADLINE_EXCEEDED"]) {
    const ok = await scripted([{ ms: 20_000, answer: { error } }, { ms: 1400 }, { ms: 1000 }]);
    assert.deepEqual(ok.calls.map((c) => c[0]), ["/usage", "/usage", "/credits"], error);
    assert.equal(ok.r.status, "ok");
    const bad = await scripted([{ ms: 100, answer: { error } }, { ms: 100, answer: { error } }]);
    assert.equal(bad.r.last_error, "quota_deadline_exceeded");
    assert.equal(bad.r.transient, true);
  }
});

test("no retry: rate limit, sign-in, a model's reply or an unknown error", async () => {
  const cases = [
    [{ error: "http_429", retry_seconds: 600 }, "error", "http_429", 1100],
    [{ error: "RESOURCE_EXHAUSTED" }, "error", "http_429", 800],
    [{ error: "http_429", retry_seconds: "soon" }, "error", "http_429", 800],
    // A long wait is kept as it is (up to a week), never cut down to the default.
    [{ error: "http_429", retry_seconds: 172_800 }, "error", "http_429", 500 + 172_800],
    [{ error: "http_429", retry_seconds: 1e12 }, "error", "http_429", 500 + 7 * 86_400],
    [{ error: "login_required" }, "connect_needed", "login_required", null],
    [{ error: "http_403" }, "connect_needed", "login_required", null],
    [{ error: "UNAUTHENTICATED" }, "connect_needed", "login_required", null],
    [{ error: "auth_error" }, "connect_needed", "login_required", null],
    [{ error: "auth_timed_out" }, "connect_needed", "login_required", null],
    [{ error: "rate_limited" }, "error", "http_429", 800],
    // The model was involved: never asked for again, even when it names a deadline.
    [{ error: "deadline_exceeded", num_turns: 1 }, "error", "quota_command_invalid", undefined],
    [{ error: "timeout", usage: { output_tokens: 9 } }, "error", "quota_command_invalid", undefined],
    [{ error: "timeout", conversation_id: "c-1" }, "error", "quota_command_invalid", undefined],
    [{ error: "internal error for someone@example.com" }, "error", "quota_unavailable", null],
    [{ error: "odd_token_from_the_cli" }, "error", "quota_unavailable", null],
    [{ error: { message: "nested" } }, "error", "quota_unavailable", null],
    [{ ...quota(), num_turns: 1 }, "unavailable", null, undefined],
  ];
  for (const [answer, status, code, retryUntil] of cases) {
    const { calls, r } = await scripted([{ ms: 100, answer }]);
    assert.deepEqual(calls.map((c) => c[0]), ["/usage"], JSON.stringify(answer));
    assert.equal(r.status, status);
    assert.equal(r.last_error, code);
    assert.equal(r.retry_until, retryUntil);
    assert.ok(!r.transient);
    // Only fixed codes are kept: nothing the CLI said.
    assert.ok(!/someone@example|odd_token|nested/.test(JSON.stringify(r)));
  }
});

test("AI credits: a temporary failure is tried once more inside the budget", async () => {
  const ok = await scripted([{ ms: 1500 }, { ms: "all", fail: slow() }, { ms: 11_200, answer: credits(42) }]);
  assert.deepEqual(ok.calls, [["/usage", 23_000], ["/credits", 15_000], ["/credits", 15_000]]);
  assert.deepEqual(ok.r.groups[0].ai_credits, { status: "ok", remaining: 42 });
  assert.equal(ok.r.transient, false);
  assert.ok(ok.elapsed <= 40_000);
  // Still failing: the quota stands, no earlier balance is shown, and the next run reads again.
  const bad = await scripted([{ ms: 1500 }, { ms: "all", fail: slow() }, { ms: "all", fail: slow() }]);
  assert.equal(bad.calls.length, 3);
  assert.equal(bad.r.status, "ok");
  assert.deepEqual(bad.r.groups[0].ai_credits, { status: "unavailable", reason: "quota_timeout" });
  assert.equal(bad.r.transient, true);
  assert.ok(bad.elapsed <= 40_000);
});

test("AI credits: zero, not reported, sign-in and rate limit are told apart and not retried", async () => {
  const one = async (answer) => {
    const { calls, r } = await scripted([{ ms: 1500 }, { ms: 500, answer }]);
    assert.deepEqual(calls.map((c) => c[0]), ["/usage", "/credits"]);
    assert.equal(r.status, "ok", "the quota is kept");
    assert.equal(r.transient, false);
    return r;
  };
  assert.deepEqual((await one(credits(0))).groups[0].ai_credits, { status: "ok", remaining: 0 });
  assert.deepEqual((await one(credits(undefined))).groups[0].ai_credits, { status: "unavailable", reason: "not_reported" });
  assert.deepEqual((await one({ error: "http_401" })).groups[0].ai_credits, { status: "unavailable", reason: "login_required" });
  assert.deepEqual((await one({ ...credits(5), num_turns: 1 })).groups[0].ai_credits, { status: "unavailable", reason: "quota_command_invalid" });
  // A rate limit's own wait is kept, so neither an automatic nor a manual read asks again before it.
  const limited = await one({ error: "http_429", retry_seconds: 900 });
  assert.deepEqual(limited.groups[0].ai_credits, { status: "unavailable", reason: "http_429" });
  assert.equal(limited.retry_until, 500 + 900);
  assert.equal((await one({ error: "http_429" })).retry_until, 500 + 300);
  assert.equal((await one(credits(3))).retry_until, null);
});

test("failure text is only matched to a fixed code", () => {
  assert.equal(agyFailure("Print mode: /usage failed: retrieving quota summary: failed to retrieve user quota summary: context deadline exceeded"), "quota_deadline_exceeded");
  assert.equal(agyFailure("rpc error: code = ResourceExhausted"), "http_429");
  assert.equal(agyFailure("unexpected status 429 Too Many Requests"), "http_429");
  assert.equal(agyFailure("Print mode: silent auth failed"), "login_required");
  assert.equal(agyFailure("Print mode: auth timed out"), "login_required");
  assert.equal(agyFailure("status: 401"), "login_required");
  for (const t of ["auth_error", "auth-error", "silent_auth_failed", "login-required", "not_logged_in", "permission_denied", "PERMISSION_DENIED"]) assert.equal(agyFailure(t), "login_required", t);
  for (const t of ["deadline_exceeded", "deadline-exceeded", "DeadlineExceeded", "timed_out", "time-out", "timeout"]) assert.equal(agyFailure(t), "quota_deadline_exceeded", t);
  for (const t of ["rate_limited", "rate-limit", "resource_exhausted", "too_many_requests", "http_429"]) assert.equal(agyFailure(t), "http_429", t);
  assert.equal(agyFailure("panic: something else"), "quota_command_failed");
  assert.equal(agyFailure(""), "quota_command_failed");
  // The normal start-up line of every run is not a sign-in problem, and a time is not a status.
  assert.equal(agyFailure("Print mode: not authenticated, trying silent auth\nPrint mode: silent auth succeeded\nI1222 22:15:12.401 done"), "quota_command_failed");
});

// ---- The real process path, with a stand-in CLI ---------------------------------
const FAKE = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
function fake(mode) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-usage-agy-")), "runs.log");
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")) : []);
  return { read: commandReader(process.execPath, [FAKE, mode, log]), runs, sent: () => runs().map((r) => r[0]) };
}
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const gone = async (pid) => { for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };

test("agy 1.6.3: the CLI's own 20-second deadline (nonzero exit) is retried and recovers", async () => {
  const cli = fake("deadline-once");
  const r = await collectAgy({ read: cli.read, now: () => 123, wait: async () => {} });
  assert.deepEqual(cli.sent(), ["/usage", "/usage", "/credits"]);
  assert.equal(r.status, "ok");
  assert.equal(r.last_error, null);
  assert.equal(r.groups[0].windows[0].remaining_percent, 50);
  assert.equal(r.groups[0].observed_at, 123);
  assert.deepEqual(r.groups[0].ai_credits, { status: "ok", remaining: 7 });
});

test("agy 1.6.3: a deadline on both tries keeps its cause as a code, not the CLI's text", async () => {
  const cli = fake("deadline");
  const r = await collectAgy({ read: cli.read, wait: async () => {} });
  assert.deepEqual(cli.sent(), ["/usage", "/usage"]);
  assert.equal(r.status, "error");
  assert.equal(r.last_error, "quota_deadline_exceeded");
  assert.equal(r.transient, true);
  assert.deepEqual(r.groups, []);
  assert.ok(!/Print mode|quota summary|context/.test(JSON.stringify(r)));
});

test("a nonzero exit that says rate limit or sign-in is honored, not retried", async () => {
  const rate = fake("rate");
  const limited = await collectAgy({ read: rate.read, now: () => 100, wait: async () => {} });
  assert.deepEqual(rate.sent(), ["/usage"]);
  assert.equal(limited.status, "error");
  assert.equal(limited.last_error, "http_429");
  assert.equal(limited.retry_until, 400);
  assert.ok(!limited.transient);
  assert.ok(!JSON.stringify(limited).includes("example.com"));
  const login = fake("login");
  const signin = await collectAgy({ read: login.read, wait: async () => {} });
  assert.deepEqual(login.sent(), ["/usage"]);
  assert.equal(signin.status, "connect_needed");
  assert.equal(signin.last_error, "login_required");
});

test("output that is not a command answer is never asked for again", async () => {
  for (const mode of ["text", "model", "tokens"]) {
    const cli = fake(mode);
    const r = await collectAgy({ read: cli.read, wait: async () => {} });
    assert.deepEqual(cli.sent(), ["/usage"], mode);
    assert.equal(r.status, "error");
    assert.equal(r.last_error, "quota_command_invalid");
    assert.ok(!r.transient);
  }
  const missing = await collectAgy({ read: commandReader(path.join(os.tmpdir(), "no-such-agy-cli")), wait: async () => {} });
  assert.equal(missing.last_error, "quota_cli_missing");
  assert.ok(!missing.transient);
});

test("a CLI that ignores SIGTERM is killed on time", async () => {
  const cli = fake("hang");
  const started = Date.now();
  await assert.rejects(cli.read("/usage", 1500), (e) => e.message === "quota_timeout" && e.transient === true);
  assert.ok(Date.now() - started < 4000, "settled at the time limit");
  assert.ok(await gone(cli.runs()[0][1]), "the process is gone");
});

test("what a CLI printed before it stopped answering still decides: no retry on rate limit, sign-in or a model reply", async () => {
  const run = async (mode) => {
    const cli = fake(mode);
    const read = (command, timeout) => cli.read(command, Math.min(timeout, 1500));
    const r = await collectAgy({ read, now: () => 100, wait: async () => {} });
    assert.ok(await gone(cli.runs()[0][1]), `${mode}: the process is gone`);
    return { r, sent: cli.sent() };
  };
  const rate = await run("rate-hang");
  assert.deepEqual(rate.sent, ["/usage"]);
  assert.equal(rate.r.last_error, "http_429");
  assert.equal(rate.r.retry_until, 100 + 172_800, "a wait of more than a day is kept");
  assert.ok(!rate.r.transient);
  const login = await run("login-hang");
  assert.deepEqual(login.sent, ["/usage"]);
  assert.equal(login.r.status, "connect_needed");
  const model = await run("model-hang");
  assert.deepEqual(model.sent, ["/usage"]);
  assert.equal(model.r.last_error, "quota_command_invalid");
  assert.ok(!model.r.transient);
  // The whole answer was printed: it is used, and the CLI is still ended.
  const answer = fake("answer-hang");
  const payload = await answer.read("/usage", 1500);
  assert.equal(payload.command.name, "usage");
  assert.ok(await gone(answer.runs()[0][1]));
});

test("a helper process holding the CLI's pipes does not delay the time limit", { skip: process.platform === "win32" }, async () => {
  const cli = fake("hold-pipes");
  const started = Date.now();
  await assert.rejects(cli.read("/usage", 1500), (e) => e.message === "quota_timeout");
  assert.ok(Date.now() - started < 3500, "did not wait for the helper's 4 seconds");
  assert.ok(await gone(cli.runs()[0][1]));
});

test("a slow first /credits is ended and the second try gives the balance", async () => {
  // Real timers: the stand-in's first /credits never answers. The time limit is the reader's.
  const cli = fake("credits-slow-once");
  const read = (command, timeout) => cli.read(command, command === "/credits" ? Math.min(timeout, 1500) : timeout);
  const r = await collectAgy({ read, wait: async () => {} });
  assert.deepEqual(cli.sent(), ["/usage", "/credits", "/credits"]);
  assert.equal(r.status, "ok");
  assert.deepEqual(r.groups[0].ai_credits, { status: "ok", remaining: 7 });
  assert.equal(r.transient, false);
  assert.ok(await gone(cli.runs()[1][1]));
});

test("runAgy returns the answer of a normal run", async () => {
  const cli = fake("ok");
  const payload = await cli.read("/usage", 10_000);
  assert.equal(payload.command.name, "usage");
  await assert.rejects(runAgy(process.execPath, [FAKE, "nope", path.join(os.tmpdir(), "herdr-usage-agy-unused.log")], 10_000), (e) => e.transient === true);
});
