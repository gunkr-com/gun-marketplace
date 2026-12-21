import test from "node:test";
import assert from "node:assert/strict";
import { collectAgy, parseAgyCredits, parseAgyQuota } from "../lib/sources/agy.mjs";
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
  for (const bad of [credits(undefined), credits(null), credits("1234"), credits(-1), {}, null,
    { ...credits(5), num_turns: 1 }, { ...credits(5), conversation_id: "c" }, { ...credits(5), usage: { output_tokens: 3 } },
    { ...credits(5), command: { name: "usage", data: { remaining_credits: 5 } } }]) {
    assert.deepEqual(parseAgyCredits(bad), { status: "unavailable" });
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
  assert.deepEqual(r.groups[0].ai_credits, { status: "unavailable" });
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

test("AI credits: both reads fit in the mods' 45-second limit", async () => {
  const run = async (usageMs) => {
    let t = 0;
    const timeouts = {};
    const r = await collectAgy({ clock: () => t, read: async (command, timeout) => {
      timeouts[command] = timeout;
      if (command === "/usage") { t += usageMs; return quota(); }
      return credits(1);
    } });
    return { timeouts, r };
  };
  assert.deepEqual((await run(1500)).timeouts, { "/usage": 35000, "/credits": 8000 });
  assert.deepEqual((await run(35000)).timeouts, { "/usage": 35000, "/credits": 5000 });
  // Out of time: the quota is returned without trying.
  const late = await run(39500);
  assert.deepEqual(late.timeouts, { "/usage": 35000 });
  assert.equal(late.r.status, "ok");
  assert.deepEqual(late.r.groups[0].ai_credits, { status: "unavailable" });
});
