"""0.6.7: after the receipt, did the fresh chat start to work? One start prompt for a provably empty turn, else none.

Herdr, the clock and the terminal are scripted as in test_reliability; nothing here reaches a real Codex or Herdr.
"""

import json
import subprocess
import unittest
from unittest.mock import patch

import test_reliability as reliability
from test_context_handoff import FRESH, OBJECTIVE, OLD, event, handoff

PERSON = "my own private request"


def context_rows(turn):
    """What Codex 0.179.0 records before the prompt hook decides (measured in an isolated chat, texts synthetic)."""
    message = lambda role, text: {"type": "response_item", "payload": {
        "type": "message", "role": role, "content": [{"type": "input_text", "text": text}]}}
    return [
        event("task_started", turn_id=turn), {"type": "response_item", "payload": {"type": "additional_tools"}},
        message("developer", "<permissions>"), message("developer", "<skills_instructions>"),
        message("user", "<environment_context>\n</environment_context>"), {"type": "world_state", "payload": {"full": True}},
        {"type": "turn_context", "payload": {"turn_id": turn}}, event("thread_settings_applied"),
    ]


def prompt_rows(text):
    return [
        {"type": "response_item", "payload": {"type": "message", "role": "user",
                                              "content": [{"type": "input_text", "text": text}]}},
        event("item_completed", item={"type": "UserMessage", "id": "u", "content": [{"type": "text", "text": text}]}),
    ]


def shown(text, prompt=handoff.PLACEHOLDER):
    """The receiving chat with its prompt on screen, wrapped as in a narrow terminal, above the composer."""
    lines = [text[i:i + 60] for i in range(0, len(text), 60)]
    return FRESH.replace(handoff.PLACEHOLDER, "› " + "\n  ".join(lines) + "\n\n" + prompt)


def done(turn, last=None):
    return [event("task_complete", turn_id=turn, last_agent_message=last)]


ANSWER = [event("item_completed", item={"type": "AgentMessage", "id": "a", "content": [{"type": "Text", "text": "ok"}]})]
CALL = [{"type": "response_item", "payload": {"type": "function_call", "name": "exec_command", "arguments": "{}"}}]


@reliability.own_tests_only
class StartCheckTests(reliability.SwitchTests):
    def setUp(self):
        super().setUp()
        self.fresh = self.root / "rollout-fresh.jsonl"
        self.fresh.write_text(json.dumps({"type": "session_meta", "payload": {"id": "fresh"}}) + "\n")
        self.goal = self.source_goal = ("none", None)
        self.on_start, self.starts, self.on_screen = None, [], True
        self.after = []  # (seconds after the receipt, action)
        self.receiving = lambda text: prompt_rows(text) + done("first")  # the turn that received the continuation
        self.on_send = self.send
        for name, value in (("goal_state", lambda path, session, *a: self.goal if session == "fresh" else self.source_goal), ("terminal_info", self.term.info)):
            patcher = patch.object(handoff, name, side_effect=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def append(self, *rows):
        with self.fresh.open("a") as stream:
            stream.writelines((row if isinstance(row, str) else json.dumps(row)) + "\n" for row in rows)

    def hook(self, prompt, turn, session="fresh", terminal="t1", **fields):
        """main()'s UserPromptSubmit order for the prompts these tests use."""
        payload = {"session_id": session, "turn_id": turn, "cwd": str(self.root), "prompt": prompt,
                   "transcript_path": str(self.fresh), **fields}
        own = handoff.start_hook(payload, self.root, terminal)
        if own is not None:
            return own
        handoff.mark_takeover(payload, self.root, terminal)
        handoff.end_restoration_wait(payload, self.root, terminal)
        return handoff.prompt_hook(payload, self.root, terminal)

    def send(self, text):
        started = {"started": True, "status": "idle", "turn": self.term.turn}
        if text.startswith("Codex Context Handoff start check"):
            self.starts.append(text)
            if self.on_start:
                return self.on_start(text)
            return self.accept(text) or started
        self.append(*context_rows("first"))
        self.assertNotIn("decision", self.hook(text, "first"))
        rows = self.receiving(text)
        self.append(*rows)
        self.term.set(screen=shown(text) if self.on_screen else FRESH)
        self.term.set(status="idle", turn=self.term.turn + 1) if rows[-1].get("payload", {}).get("type") == "task_complete" \
            else self.term.set(status="working")
        for seconds, action in self.after:
            self.clock.at(seconds, action)
        return started

    def accept(self, text, answer=True):
        self.append(*context_rows("second"))
        self.start_result = self.hook(text, "second")
        self.append(*prompt_rows(text), *(CALL + ANSWER if answer else []), *done("second", "ok" if answer else None))

    def write_more_source(self):
        with self.transcript.open("a") as stream:
            stream.writelines(json.dumps(row) + "\n" for row in context_rows("later") + prompt_rows(PERSON))

    def stages(self):
        return self.ledger()["stages"]

    def run_received(self):
        self.received_at = self.clock.now
        self.run_switch()
        self.log = "\n".join(self.logs)
        self.assertEqual(self.state.with_suffix(".received").read_text(), "fresh\n")
        self.assertEqual(len([s for s in self.sends if s.startswith("Codex Context Handoff: ")]), 1)
        self.assertEqual(len(self.keys), 1)
        self.assertFalse(self.state.with_suffix(".closed").exists())
        self.assertNotIn(PERSON, self.log)

    def assert_no_start(self, why):
        self.run_received()
        self.assertEqual(self.starts, [])
        self.assertFalse(self.state.with_suffix(".start-sent").exists())
        self.assertIn(why, self.stages()["start-unconfirmed"]["why"])
        self.assertNotIn("work-started", self.stages())

    def again(self):
        self.doCleanups()
        self.setUp()

    def test_work_in_the_receiving_turn_is_recorded_apart_from_the_restore(self):
        for name, rows in (("answer", ANSWER), ("tool call", CALL),
                           ("reasoning", [{"type": "response_item", "payload": {"type": "reasoning"}}])):
            with self.subTest(name):
                self.receiving = lambda text: prompt_rows(text) + rows
                self.run_received()
                self.assertEqual(self.starts, [])
                self.assertEqual(self.stages()["work-started"]["chat"], "fresh")
                self.assertFalse(self.state.with_suffix(".restored").exists())
                self.assertLess(self.clock.now - self.received_at, 30)
            self.again()

    def test_an_empty_receiving_turn_gets_one_start_prompt(self):
        self.receiving = lambda text: prompt_rows(text) + done("first")
        self.run_received()
        self.assertEqual(self.starts, [handoff.start_prompt(self.record)])
        self.assertTrue(self.stages()["work-started"]["restarted"])
        context = self.start_result["hookSpecificOutput"]["additionalContext"]
        self.assertIn(str(self.state.with_suffix(".md")), context)
        self.assertIn("restored", context)
        self.assertNotIn(handoff.continuation(self.record, self.state), self.starts[0] + context)
        self.assertEqual(self.ledger()["attempts"][-1]["kind"], "start")
        # Not a person's prompt: the restore checklist's own reminder is still due.
        self.assertFalse((self.root / "fresh" / ".restore-unconfirmed").exists())
        self.assertFalse((self.root / "fresh" / ".start-notice").exists())

    def test_turns_that_are_not_provably_empty_are_left_alone(self):
        cases = {
            "blocked by another hook": (lambda text: done("first"), "blocked"),
            "aborted": (lambda text: prompt_rows(text) + [event("turn_aborted", turn_id="first")], "aborted"),
            "error": (lambda text: prompt_rows(text) + [event("error", message="x")] + done("first"), "unclear"),
            "unknown row": (lambda text: prompt_rows(text) + [event("brand_new")] + done("first"), "unclear"),
            "a model request without an answer": (lambda text: prompt_rows(text) + [event("token_count", info=None)]
                                                  + done("first"), "unclear"),
            "a new kind of record": (lambda text: prompt_rows(text) + [{"type": "token_usage_record", "payload": {"n": 1}}]
                                     + done("first"), "unclear"),
            "a broken line": (lambda text: prompt_rows(text) + ["{broken"] + done("first"), "unclear"),
            "a row without a payload": (lambda text: prompt_rows(text) + [{"type": "event_msg"}] + done("first"), "unclear"),
            "only the item": (lambda text: prompt_rows(text)[:1] + done("first"), "unclear"),
            "the prompt twice": (lambda text: prompt_rows(text) * 2 + done("first"), "unclear"),
            "an error on the turn's end": (lambda text: prompt_rows(text) + [event(
                "task_complete", turn_id="first", last_agent_message=None, error="x")], "unclear"),
            "other text": (lambda text: prompt_rows(text) + prompt_rows(PERSON) + done("first"), "unclear"),
            "later turn": (lambda text: prompt_rows(text) + done("first") + [event("task_started", turn_id="x")] + done("x"),
                           "later turn"),
            "Stop reminder": (lambda text: prompt_rows(text) + [event("item_completed", item={
                "type": "HookPrompt", "id": "h"})] + done("first"), "reminded"),
        }
        for name, (rows, why) in cases.items():
            with self.subTest(name):
                self.receiving = rows
                self.assert_no_start(why)
                self.assertEqual((self.root / "fresh" / ".start-notice").exists(), why in {"blocked", "unclear"})
                self.assertFalse((self.root / "t1.notice").exists())  # another chat in that terminal never sees it
            self.again()

    def test_a_chat_that_is_still_working_is_left_alone_within_the_limit(self):
        self.receiving = prompt_rows
        self.assert_no_start("left alone")
        self.assertLess(self.clock.now - self.received_at, handoff.START_WAIT + 10)

    def test_late_work_is_seen_without_reading_the_transcript_again(self):
        self.receiving = prompt_rows
        self.after = [(20, lambda: self.append(*ANSWER))]
        reads, row = [], handoff.TurnWatch.row
        def count(watch, *args):
            reads.append(1)
            return row(watch, *args)
        with patch.object(handoff.TurnWatch, "row", count):
            self.run_received()
        self.assertIn("work-started", self.stages())
        self.assertEqual(len(reads), len(self.fresh.read_bytes().splitlines()))  # each row once

    def test_anything_a_person_did_stops_the_start_prompt(self):
        text = handoff.continuation(self.record, self.state)
        rest, draft, change = shown(text), shown(text, f"› {PERSON}"), "changed at its empty prompt"
        nonce = shown(text, f"› {PERSON} {self.record['nonce']}")
        at = lambda second, **fields: (second, lambda: self.term.set(**fields))
        folder = self.root / "fresh"
        cases = {
            "draft": ([at(0.5, screen=draft)], "text appeared"),
            "erased draft": ([at(0.5, screen=draft), at(0.9, screen=rest)], "text appeared"),
            "draft with the nonce": ([at(0.5, screen=nonce), at(0.9, screen=rest)], "text appeared"),
            "long draft": ([at(0.5, screen=draft + "\n  a\n  b\n  c"), at(0.9, screen=rest)], "text appeared"),
            "manual /clear": ([at(1.0, screen=FRESH)], change),
            "resumed chat": ([at(1.0, screen=OLD)], change),
            "new status time": ([(1.0, lambda: setattr(self.term, "since", self.term.since + 1))], change),
            "source Goal": ([(0.5, lambda: setattr(self, "source", "the Goal changed"))], "the Goal changed"),
            "source chat": ([(0.5, lambda: self.write_more_source())], "the original chat moved on"),
            "prompt": ([(0.5, lambda: self.hook(PERSON, "p"))], "already followed"),
            "off": ([(0.5, lambda: handoff.new_private_file(folder / ".off", ""))], "turned off"),
            "another handoff": ([(0.5, lambda: handoff.new_private_file(self.root / "t1.switch", "a b c"))], "pending"),
            "another turn": ([(0.5, lambda: self.term.set(turn=self.term.turn + 1))], "another turn"),
            "another process": ([(0.5, lambda: self.term.set(pid=None))], "original Codex"),
            "a Goal": ([(0.5, lambda: setattr(self, "goal", ("row", {})))], "already has a Goal"),
            "unreadable Goal": ([(0.5, lambda: setattr(self, "goal", ("unknown", "x")))], "could not be read"),
            "restored": ([(0.5, lambda: handoff.new_private_file(self.state.with_suffix(".restored"), ""))], "confirmed"),
        }
        for name in cases:
            with self.subTest(name):
                self.after, why = cases[name]
                self.source = None
                with patch.object(handoff, "goal_changed", side_effect=lambda record: self.source):
                    self.assert_no_start(why)
            self.again()
            folder = self.root / "fresh"

    def test_a_lost_reply_never_sends_twice(self):
        def lost(text):
            raise subprocess.TimeoutExpired("hc", 8)
        self.on_start = lost
        self.run_received()
        self.assertEqual(len(self.starts), 1)
        self.assertIn("not received", self.stages()["start-unconfirmed"]["why"])
        # Delivered late after all, it is still accepted once; a repeat is blocked.
        self.append(*context_rows("second"))
        self.assertNotIn("decision", self.hook(self.starts[0], "second"))
        self.assertEqual(self.hook(self.starts[0], "second")["decision"], "block")
        self.logs.clear()
        handoff.restart(self.record, self.state, "fresh", str(self.fresh), None, None)
        self.assertEqual(len(self.starts), 1)

    def test_a_start_prompt_that_starts_nothing_ends_in_a_notice(self):
        self.on_start = lambda text: self.accept(text, answer=False)
        self.run_received()
        self.assertEqual(len(self.starts), 1)
        self.assertIn("empty", self.stages()["start-unconfirmed"]["why"])
        self.assertIn(str(self.state.with_suffix(".md")), handoff.pop_start_notice(self.root, "fresh"))
        self.assertIsNone(handoff.pop_start_notice(self.root, "fresh"))  # shown once

    def test_no_attempt_left_means_no_start_prompt(self):
        for n in (2, 3):
            handoff.take_attempt(self.state, "switch", "x", "pre-clear")
        self.run_received()
        self.assertEqual(self.starts, [])
        self.assertIn("all 3 attempts are used", self.stages()["start-unconfirmed"]["why"])
        self.assertFalse(self.state.with_suffix(".start-sent").exists())

    def test_the_last_check_runs_under_the_terminal_lock(self):
        original = handoff.take_attempt
        for name, change, why in (
            ("draft", lambda: self.term.set(screen=shown(PERSON, "› x")), "last check"),
            ("work", lambda: self.append(*ANSWER), "last check"),
            ("another switch", lambda: self.hold_lock(), "switching this terminal"),
        ):
            def attempt(state, kind, *args):
                result = original(state, kind, *args)
                if kind == "start":
                    change()
                return result
            with self.subTest(name), patch.object(handoff, "take_attempt", side_effect=attempt):
                self.assert_no_start(why)
            self.again()

    def hold_lock(self):
        lock = open(self.root / "t1.lock", "a")
        self.addCleanup(lock.close)
        handoff.fcntl.flock(lock, handoff.fcntl.LOCK_EX)

    def test_a_chat_whose_received_prompt_is_not_on_screen_is_left_alone(self):
        self.on_screen = False
        self.assert_no_start("left alone")

    def test_the_hook_blocks_a_start_prompt_out_of_place(self):
        def cases(text):
            block = lambda **fields: self.hook(**{"prompt": text, "turn": "second", **fields})
            other = self.root / "other.jsonl"
            other.write_text(self.fresh.read_text())
            yield "another chat", block(session="other")
            yield "another terminal", block(terminal="t9")
            yield "another worktree", block(cwd="/elsewhere")
            yield "another transcript", block(transcript_path=str(other))
            yield "mixed with text", block(prompt=text + " " + PERSON)
            yield "opted out", handoff.start_hook({"prompt": text}, self.root, "t1", False)
            self.term.pid, pid = 999, self.term.pid
            yield "another process", block()
            self.term.pid = pid
            marker = self.state.with_suffix(".start-sent")
            sent = marker.read_text()
            marker.write_text(json.dumps({"until": 1}))
            yield "expired", block()
            marker.write_text(sent)
            before = self.fresh.read_bytes()
            self.append(*context_rows("p"), *prompt_rows(PERSON), *context_rows("second"))
            yield "after a person's turn", block()
            self.fresh.write_bytes(before)
        def start(text):
            for name, result in cases(text):
                with self.subTest(name):
                    self.assertEqual(result["decision"], "block")
                    self.assertNotIn(PERSON, result["reason"])
                    self.assertFalse(self.state.with_suffix(".start-received").exists())
            return self.accept(text)
        self.on_start = start
        self.run_received()
        self.assertIn("work-started", self.stages())

    def test_the_hook_blocks_a_start_prompt_the_plugin_did_not_send(self):
        self.receiving = prompt_rows
        self.run_received()
        self.append(*done("first"), *context_rows("second"))
        self.assertIn("did not send", self.hook(handoff.start_prompt(self.record), "second")["reason"])
        for quoted in ("what does this log line mean: ", ""):
            text = quoted + handoff.start_prompt(self.record) + " ?"
            self.assertIsNone(handoff.start_hook({"prompt": text}, self.root, "t1"))  # a person's own text
        self.assertIsNone(handoff.start_hook({"prompt": "Codex Context Handoff start check, what is it?"}, self.root, "t1"))

    def test_a_transferred_goal_is_asked_for_once_and_stays_pending(self):
        transfer = {"source_session": "session", "objective": OBJECTIVE, "objective_sha256": handoff.digest(OBJECTIVE),
                    "remaining": 100, "lineage": {}, "goal_id": "g", "created_at_ms": 1, "paused_at_ms": 2, "token_budget": 200}
        paused = {"status": "paused", "goal_id": "g", "objective_sha256": handoff.digest(OBJECTIVE), "created_at_ms": 1,
                  "updated_at_ms": 2, "token_budget": 200}
        self.source_goal = ("row", paused)
        self.state.with_suffix(".goal.json").write_text(json.dumps(transfer))
        with patch.object(handoff, "goal_consent", return_value={"since": "x"}), \
                patch.object(handoff, "goal_changed", return_value=None):
            self.run_received()
        self.assertEqual(len(self.starts), 1)
        self.assertIn(handoff.create_goal_args(transfer), self.start_result["hookSpecificOutput"]["additionalContext"])
        self.assertTrue((self.root / "fresh" / ".goal-restore").is_file())
        self.assertFalse((self.root / "fresh" / ".goal-mismatch").exists())
        self.again()
        self.state.with_suffix(".goal.json").write_text(json.dumps(transfer))
        consent = [{"since": "x"}]
        self.after = [(0.5, consent.clear)]
        with patch.object(handoff, "goal_consent", side_effect=lambda root: consent[0] if consent else None), \
                patch.object(handoff, "goal_changed", return_value=None):
            self.assert_no_start("Goal transfer was turned off")
        for name, goal in (("resumed", ("row", {**paused, "status": "active"})), ("another", ("row", {**paused, "goal_id": "h"})),
                           ("touched", ("row", {**paused, "updated_at_ms": 3})), ("gone", ("none", None))):
            self.again()
            self.source_goal = goal
            self.state.with_suffix(".goal.json").write_text(json.dumps(transfer))
            with self.subTest(name), patch.object(handoff, "goal_consent", return_value={"since": "x"}), \
                    patch.object(handoff, "goal_changed", return_value=None):
                self.assert_no_start("not the one this handoff paused")


if __name__ == "__main__":
    unittest.main()
