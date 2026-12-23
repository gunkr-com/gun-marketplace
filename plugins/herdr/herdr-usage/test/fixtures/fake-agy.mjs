// A stand-in for the agy CLI in tests: node fake-agy.mjs <mode> <log file> -p <command> --output-format json
// Each run appends "<command> <pid>" to the log file, then behaves as the mode says.
import fs from "node:fs";
import { spawn } from "node:child_process";

const [mode, log, , command] = process.argv.slice(2);
fs.appendFileSync(log, `${command} ${process.pid}\n`);
const runs = fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith(`${command} `)).length;

const answer = (name, data) => JSON.stringify({ status: "SUCCESS", conversation_id: "", num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }, command: { name, data } });
const good = () => process.stdout.write(command === "/usage"
  ? answer("usage", { groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: 0.5 }] }] })
  : answer("credits", { remaining_credits: 7, upgrade_uri: "https://example.com/upgrade" }));
const die = (text, code = 1) => { process.stderr.write(`${text}\n`); process.exit(code); };
// What agy 1.6.3 logs when its own 20-second quota request runs out.
const DEADLINE = "Print mode: /usage failed: retrieving quota summary: failed to retrieve user quota summary: context deadline exceeded";
const hang = () => { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); };

if (mode === "ok") good();
else if (mode === "deadline") die(DEADLINE);
else if (mode === "deadline-once") { if (command === "/usage" && runs === 1) die(DEADLINE); else good(); }
else if (mode === "credits-slow-once") { if (command === "/credits" && runs === 1) hang(); else good(); }
else if (mode === "rate") die("Print mode: /usage failed: rpc error: code = ResourceExhausted (HTTP 429) for account someone@example.com");
else if (mode === "login") die("Print mode: silent auth failed");
else if (mode === "text") process.stdout.write("Here is a summary of your usage.\n");
else if (mode === "tokens") { process.stdout.write(JSON.stringify({ error: "deadline_exceeded", usage: { input_tokens: 12 } })); process.exit(1); }
else if (mode === "model") { process.stdout.write(JSON.stringify({ status: "SUCCESS", conversation_id: "c-1", num_turns: 1, response: "text" })); process.exit(1); }
else if (mode === "hang") hang();
// Printed, then never exits: what was printed still decides.
else if (mode === "answer-hang") { good(); hang(); }
else if (mode === "rate-hang") { process.stdout.write(JSON.stringify({ error: "http_429", retry_seconds: 172800 })); hang(); }
else if (mode === "login-hang") { process.stderr.write("Print mode: silent auth failed\n"); hang(); }
else if (mode === "model-hang") { process.stdout.write(JSON.stringify({ status: "SUCCESS", conversation_id: "c-1", num_turns: 1, response: "text" })); hang(); }
else if (mode === "hold-pipes") {
  // A helper process that outlives the CLI and keeps its output pipes open.
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { stdio: "inherit", detached: true }).unref();
  hang();
} else die(`unknown mode ${mode}`, 2);
