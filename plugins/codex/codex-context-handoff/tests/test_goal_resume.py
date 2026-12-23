"""0.7.0: an active Goal moves to a chat that Codex creates and opens with its own `/resume <id>`.

A chat opened by /clear has no Goal tools in Codex 0.179 while a model with the persistent reasoning effort is
offered; a resumed chat has them. So before the Goal is asked to pause, Codex creates a clean chat on the original
chat's model, effort, approvals and permissions (hooks/resume_target.py, tested in test_resume_target), and the
switch types `/resume <id>` instead of /clear. The continuation runs only in that very chat, and no tool runs there
until its turn is proven to run with the original chat's settings.

The creation step is replaced here: these tests never start Codex.
"""

import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import test_context_handoff as base
import test_goal_keep as keep
import test_reliability as reliability

handoff = base.handoff
STEP = handoff.side_step("resume_target")
MODE = next(iter(STEP.SUPPORTED))
TURN = {"model": "gpt-6.3-astra", "effort": "persistent", "approval_policy": "never",
        "approvals_reviewer": STEP.REVIEWERS[0], "sandbox_policy": {"type": MODE},
        "permission_profile": STEP.SUPPORTED[MODE]}
OPTIONS = STEP.options_of(TURN)
B = "01a2b3c4-0000-4000-8000-00000000000b"


def turn_row(turn=None, **changes):
    return {"type": "turn_context", "payload": dict(TURN, **({"turn_id": turn} if turn else {}), **changes)}


class Created:
    """Stands in for Codex creating the chat: the module's own records and rules, no app-server."""

    def start_step(self, folder):
        self.assertIsNotNone(OPTIONS, "the test turn is not one resume_target accepts")
        self.created = Path(folder) / f"rollout-2026-12-22T00-00-00-{B}.jsonl"
        self.created.write_text(json.dumps({"type": "session_meta", "payload": {
            "id": B, "session_id": B, "cwd": str(folder), "source": "vscode", "thread_source": "user"}}) + "\n"
            + json.dumps(turn_row()) + "\n")
        self.target = STEP.Target(B, str(self.created), TURN["model"], TURN["effort"], OPTIONS, "0" * 64)
        self.record_of_target = STEP.to_record(self.target)
        for name, value in (("source_options", lambda transcript: OPTIONS), ("check", lambda target, cwd: None)):
            patcher = patch.object(STEP, name, side_effect=value)
            setattr(self, name, patcher.start())
            self.addCleanup(patcher.stop)
        self.create = patch.object(STEP, "create", return_value=self.target).start()
        self.addCleanup(patch.stopall)
        patch.object(handoff, "target_step", return_value=STEP).start()


class RouteTests(unittest.TestCase, Created):
    """Before anything is armed: which way an active Goal leaves its chat."""

    for name in ("setUp", "eligible", "payload", "control", "meta", "write_events", "set_goal", "append", "consent",
                 "goal_turn", "pre", "gate_arm"):
        vars()[name] = getattr(base.GoalTransferTests, name)
    for name in ("models", "stop", "untouched", "dormant_goal"):
        vars()[name] = getattr(keep.GoalKeepTests, name)
    del name

    def ready(self, models=keep.PERSISTENT, consent=True, **goal):
        self.start_step(self.root)
        patch.object(handoff, "codex_home", return_value=self.root).start()
        self.models(models)
        self.set_goal(**goal)
        if consent:
            self.consent()
        self.goal_turn()

    def armed(self):
        return json.loads(handoff.store_for(self.root, "session", "turn").read_text())

    def test_a_created_chat_arms_the_transfer(self):
        self.ready(token_budget=1_000_000)
        result = self.pre()
        self.assertTrue(base.denied(result), result)
        self.assertIn("get_goal", result["hookSpecificOutput"]["permissionDecisionReason"])
        goal = self.armed()["goal"]
        self.assertEqual(goal["mode"], "transfer")
        self.assertEqual(goal["target"], self.record_of_target)
        self.create.assert_called_once()
        args, options = self.create.call_args
        self.assertEqual(args, (str(self.root), OPTIONS))
        self.assertEqual((options["pid"], options["codex_home"]), (123, str(self.root)))
        self.assertEqual(json.loads((self.root / "session" / ".target.json").read_text()), self.record_of_target)
        self.assertFalse((self.root / "session" / ".target-failed").exists())

    def test_stop_arms_it_too(self):
        self.ready()
        result = self.stop()
        self.assertEqual(result["decision"], "block")
        self.assertEqual(self.armed()["goal"]["target"]["id"], B)

    def test_handoff_now_arms_it_and_tries_again_after_a_failure(self):
        self.ready()
        (self.root / "session").mkdir()
        (self.root / "session" / ".target-failed").write_text("Codex did not answer.\n")
        with self.eligible():
            result = handoff.manual_hook(dict(self.payload(), prompt="handoff now"), self.root, "t1")
        self.assertNotEqual(result.get("decision"), "block", result)
        self.assertEqual(self.armed()["goal"]["target"]["id"], B)
        self.create.assert_called_once()

    def test_a_chat_that_cannot_be_created_keeps_the_goal_and_is_not_asked_for_again(self):
        self.ready()
        self.create.side_effect = STEP.Refused("Codex's app-server did not answer in time.")
        first = self.pre()
        self.assertFalse(base.denied(first), first)
        self.assertIn("opens new chats without Goal tools", first["systemMessage"])
        self.assertIn("no chat could be created for it to continue in (Codex's app-server did not answer in time.)",
                      first["systemMessage"])
        self.assertIn("The Goal is left as it is", first["systemMessage"])
        self.untouched()
        self.assertEqual(self.pre("apply_patch"), {})
        self.assertEqual(self.stop(), {})
        self.create.assert_called_once()  # not at every tool call
        self.assertEqual(handoff.goal_state(str(self.transcript), "session")[1]["status"], "active")

    def test_a_hook_that_died_while_the_chat_was_created_does_not_create_another(self):
        self.ready()
        self.create.side_effect = KeyboardInterrupt  # the hook was stopped
        with self.assertRaises(KeyboardInterrupt):
            self.pre()
        self.create.side_effect = None
        self.assertFalse(base.denied(self.pre()))
        self.create.assert_called_once()
        self.untouched()

    def test_only_one_of_two_hooks_creates_the_chat(self):
        self.ready()

        def meanwhile(*args, **options):
            other = self.pre("apply_patch")  # a second tool call of the same turn
            self.assertEqual(other, {})
            return self.target
        self.create.side_effect = meanwhile
        self.assertTrue(base.denied(self.pre()))
        self.create.assert_called_once()

    def test_no_chat_is_created_without_what_a_transfer_needs(self):
        for name, ready, said in (
            ("no consent", {"consent": False}, "with `handoff goal transfer on` the Goal can move"),
            ("budget used up", {"token_budget": 10, "tokens_used": 10}, "opens new chats without Goal tools"),
            ("unreadable model list", {"models": "{"}, "is missing or could not be read"),
        ):
            with self.subTest(name):
                base.GoalTransferTests.setUp(self)
                self.ready(**ready)
                result = self.pre()
                self.assertFalse(base.denied(result), result)
                self.assertIn(said, result["systemMessage"])
                self.create.assert_not_called()
                self.untouched()
                patch.stopall()
                self.doCleanups()

    def test_a_goal_codex_is_not_running_stays_as_in_0_6_8(self):
        self.start_step(self.root)
        patch.object(handoff, "codex_home", return_value=self.root).start()
        self.models(keep.PERSISTENT)
        self.dormant_goal()
        self.consent()
        self.goal_turn(trigger="user")
        result = self.pre()
        self.assertFalse(base.denied(result))
        self.assertIn("`codex resume session`", result["systemMessage"])
        self.create.assert_not_called()

    def test_a_chat_opened_by_clear_is_used_while_it_can_take_the_goal(self):
        self.ready(models=keep.PLAIN)
        self.gate_arm()
        self.assertNotIn("target", self.armed()["goal"])
        self.create.assert_not_called()

    def test_settings_a_new_chat_cannot_be_given_exactly_keep_the_goal(self):
        self.ready()
        self.source_options.side_effect = lambda transcript: None
        result = self.pre()
        self.assertFalse(base.denied(result))
        self.assertIn("approvals or permissions that a new chat cannot be given exactly", result["systemMessage"])
        self.create.assert_not_called()
        self.assertFalse((self.root / "session" / ".target-failed").exists())  # nothing was tried

    def test_an_unused_chat_is_used_again_only_while_it_is_the_clean_one(self):
        self.ready()
        (self.root / "session").mkdir()
        (self.root / "session" / ".target.json").write_text(json.dumps(self.record_of_target))
        self.assertTrue(base.denied(self.pre()))
        self.create.assert_not_called()
        self.assertEqual(self.armed()["goal"]["target"], self.record_of_target)

    def test_a_chat_that_was_used_or_made_for_other_settings_is_never_opened(self):
        for name, spoil in (("used", lambda: setattr(self.check, "side_effect", STEP.Refused("not clean"))),
                            ("other settings", lambda: setattr(self.source_options, "side_effect", lambda t: other))):
            with self.subTest(name):
                base.GoalTransferTests.setUp(self)
                self.ready()
                other = STEP.options_of(dict(TURN, model="gpt-6.2-sol"))
                later = STEP.Target("01a2b3c4-0000-4000-8000-00000000000c", str(self.created), other.model,
                                    other.effort, other, "1" * 64)
                (self.root / "session").mkdir()
                (self.root / "session" / ".target.json").write_text(json.dumps(self.record_of_target))
                spoil()
                self.create.return_value = later
                self.assertTrue(base.denied(self.pre()))
                self.create.assert_called_once()
                self.assertEqual(self.armed()["goal"]["target"]["id"], later.id)
                patch.stopall()
                self.doCleanups()

    def test_nothing_is_armed_when_the_chat_changed_while_the_chat_was_created(self):
        for name, change in (("handoff off", lambda: (self.root / "session" / ".off").write_text("")),
                             ("consent withdrawn", lambda: self.control("handoff goal transfer off")),
                             ("the Goal ended", lambda: self.set_goal(status="complete"))):
            with self.subTest(name):
                base.GoalTransferTests.setUp(self)
                self.ready()

                def create(*args, **options):
                    change()
                    return self.target
                self.create.side_effect = create
                result = self.pre()
                self.assertFalse(base.denied(result), result)
                self.assertNotIn("systemMessage", result)
                self.assertFalse(handoff.store_for(self.root, "session", "turn").exists())
                self.assertFalse((self.root / "session" / ".goal-requested").exists())
                patch.stopall()
                self.doCleanups()

    def test_the_route_can_be_turned_off(self):
        self.ready()
        with patch.dict(os.environ, {"CODEX_CONTEXT_HANDOFF_RESUME": "0"}):
            result = self.pre()
        self.assertFalse(base.denied(result))
        self.assertIn("CODEX_CONTEXT_HANDOFF_RESUME=0", result["systemMessage"])
        self.create.assert_not_called()


@reliability.own_tests_only
class ResumeSwitchTests(reliability.SwitchTests, Created):
    """The switch of a handoff whose Goal goes to a created chat: `/resume <id>` instead of /clear."""

    def setUp(self):
        super().setUp()
        self.start_step(self.root)
        self.record["goal"] = {"mode": "transfer", "target": self.record_of_target}
        self.state.write_text(json.dumps(self.record))
        for name, value in (("goal_changed", None), ("goal_consent", {"since": "x"})):
            patcher = patch.object(handoff, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.typed, self.arrives_in, self.model = [], B, TURN["model"]

    def fake_hc(self, *args, timeout=8):
        if args[0] == "keys":
            self.typed.append(list(args[3:]))
        return super().fake_hc(*args, timeout=timeout)

    def deliver(self, prompt, session=None):
        payload = {"session_id": session or self.arrives_in, "turn_id": "first", "cwd": str(self.root),
                   "prompt": prompt, "model": self.model, "transcript_path": str(self.created)}
        notice, held = handoff.mark_takeover(payload, self.root, "t1")
        if held:
            return {"decision": "block", "reason": held}
        return handoff.prompt_hook(payload, self.root, "t1")

    def saved(self, **changes):
        """What the created chat holds when the continuation arrives: another record than it was created with."""
        with self.created.open("a") as stream:
            stream.write(json.dumps(turn_row(**changes)) + "\n")

    def continuations(self):
        return [text for text in self.sends if text.startswith("Codex Context Handoff: session")]

    def closed(self):
        return self.state.with_suffix(".closed").read_text()

    def test_the_created_chat_is_opened_and_receives_the_continuation(self):
        # The original chat's last turn ran Persistent mode: the created chat already does, so no /model is typed.
        with self.transcript.open("a") as stream:
            stream.write(json.dumps(turn_row("turn")) + "\n")
        self.run_switch()
        self.assertEqual(self.typed, [["/", "r", "e", "s", "u", "m", "e", "space", *B, "enter"]])
        self.assertEqual(self.sends, [handoff.continuation(self.record, self.state)])
        self.assertEqual(self.state.with_suffix(".received").read_text(), B + "\n")
        clear = self.ledger()["clear"]
        self.assertEqual(clear["command"], f"/resume {B}")
        self.assertNotIn("model", self.ledger())
        check = json.loads((self.root / B / ".settings-check").read_text())
        self.assertEqual((check["target"], check["turn"], check["source"]), (self.record_of_target, "first", "session"))
        self.assertFalse((self.root / "session" / ".target.json").exists())

    def test_the_continuation_runs_in_no_other_chat(self):
        self.arrives_in = "another"
        with self.assertRaises(RuntimeError):
            self.run_switch()
        self.assertEqual(self.delivered["decision"], "block")
        self.assertIn(f"it arrived in chat another, not in the chat created for it ({B})", self.delivered["reason"])
        self.assertFalse(self.state.with_suffix(".received").exists())
        self.assertIn("the continuation was not run", self.state.with_suffix(".cancelled").read_text())
        self.assertEqual(len(self.continuations()), 1)  # never sent again
        self.assertFalse((self.root / "another" / ".settings-check").exists())

    def test_a_chat_on_another_model_or_other_settings_does_not_run_it(self):
        for name, spoil, said in (
            ("model", lambda: setattr(self, "model", "gpt-6.2-sol"), "runs gpt-6.2-sol, not gpt-6.3-astra"),
            ("effort", lambda: self.saved(effort="high"), "does not run with the original chat's effort"),
            ("approvals", lambda: self.saved(approval_policy="on-request"),
             "does not run with the original chat's approval"),
        ):
            with self.subTest(name):
                reliability.SwitchTests.setUp(self)
                ResumeSwitchTests.setUp(self)
                spoil()
                with self.assertRaises(RuntimeError):
                    self.run_switch()
                self.assertEqual(self.delivered["decision"], "block")
                self.assertIn(said, self.delivered["reason"])
                self.assertFalse(self.state.with_suffix(".received").exists())
                self.assertTrue(self.state.with_suffix(".cancelled").is_file())
                patch.stopall()
                self.doCleanups()

    def test_a_chat_that_is_no_longer_the_clean_one_is_not_opened(self):
        self.check.side_effect = STEP.Refused("The new chat is not empty: something happened in it.")
        with self.assertRaises(RuntimeError):
            self.run_switch()
        self.assertEqual((self.typed, self.sends[:1]), ([], self.sends[:1]))
        self.assertEqual(self.continuations(), [])
        self.assertIn("is no longer the clean chat that was created", self.closed())
        self.assertIn("Stopped before /resume", self.closed())

    def test_nothing_is_typed_into_a_chat_that_started_to_work_after_the_last_check(self):
        real = handoff.set_phase

        def phase(state, name, **fields):
            real(state, name, **fields)
            if name == "clearing":
                self.term.set(status="working")  # between the ledger write and the command
        with patch.object(handoff, "set_phase", side_effect=phase), self.assertRaises(RuntimeError):
            self.run_switch()
        self.assertEqual(self.typed, [])
        self.assertEqual(self.continuations(), [])
        self.assertIn("the original chat reports working", self.closed())

    def test_a_resume_codex_refuses_is_reported_and_nothing_follows(self):
        def refused():
            before = self.term.turn
            self.term.set(screen=reliability.OLD.replace(
                "\n› Ask Codex to do anything", f"\n■ No saved chat found matching '{B}'.\n\n› Ask Codex to do anything"))
            return {"turn": before, "status": "done"}
        self.on_keys = refused
        with self.assertRaises(RuntimeError):
            self.run_switch()
        self.assertEqual(self.continuations(), [])
        self.assertEqual(len(self.typed), 1)  # not typed again
        self.assertIn("Codex did not open the chat created for this handoff", self.closed())

    def test_a_new_turn_in_the_original_chat_after_the_resume_stops_the_handoff(self):
        def resumed():
            before = self.term.turn
            self.term.set(screen=reliability.FRESH, status="idle")
            self.write_events(reliability.event("task_started", turn_id="later"))  # the original chat went on
            return {"turn": before, "status": "done"}
        self.on_keys = resumed
        with self.assertRaises(RuntimeError):
            self.run_switch()
        self.assertEqual(self.continuations(), [])
        self.assertIn("The old chat started another turn", self.closed())

    def test_the_resume_command_submitted_as_a_prompt_is_blocked(self):
        result = self.deliver(f"wait /resume {B}", session="session")
        self.assertEqual(result["decision"], "block")
        self.assertIn("its /resume command arrived mixed with other text", result["reason"])
        self.assertIn("the /resume command arrived as a prompt", self.state.with_suffix(".cancelled").read_text())

    def test_a_failure_says_how_to_get_back_to_the_paused_goal(self):
        self.state.with_suffix(".goal.json").write_text("{}")
        self.assertIn("open that chat with `/resume session` first", handoff.goal_paused_line(self.state))
        self.record.pop("goal")
        self.state.write_text(json.dumps(self.record))
        self.assertNotIn("/resume", handoff.goal_paused_line(self.state))


class SettingsGateTests(unittest.TestCase, Created):
    """In the created chat, after the receipt: no tool runs until the turn is proven to run as the original did."""

    setUp = base.ContextHandoffTests.setUp
    payload = base.ContextHandoffTests.payload

    def received(self, goal=False):
        self.start_step(self.root)
        self.folder = self.root / B
        self.folder.mkdir()
        (self.folder / ".settings-check").write_text(json.dumps(
            {"target": self.record_of_target, "turn": "first", "source": "session", "state": "x"}))
        if goal:
            (self.folder / ".goal-restore").write_text(json.dumps({
                "state": "x", "source_session": "session", "objective": base.OBJECTIVE,
                "objective_sha256": handoff.digest(base.OBJECTIVE), "remaining": 100}))

    def tool(self, name="exec_command", turn="first", wait=0):
        payload = self.payload(session_id=B, turn_id=turn, transcript_path=str(self.created),
                               hook_event_name="PreToolUse", tool_name=name, tool_input={}, tool_use_id="u")
        with patch.object(handoff, "settings_gate", side_effect=lambda *a: handoff.__dict__["_gate"](*a, wait=wait)):
            return handoff.gate_hook(payload, self.root, "t1")

    @classmethod
    def setUpClass(cls):
        handoff._gate = handoff.settings_gate

    def record(self, turn="first", **changes):
        with self.created.open("a") as stream:
            stream.write(json.dumps(turn_row(turn, **changes)) + "\n")

    def test_no_tool_runs_before_the_turn_s_settings_are_recorded(self):
        self.received()
        for name in ("exec_command", "create_goal", "goals__get_goal", "exec"):
            with self.subTest(name):
                result = self.tool(name)
                self.assertTrue(base.denied(result), result)
                self.assertIn("make the same call again", result["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertTrue((self.folder / ".settings-check").is_file())

    def test_the_same_settings_end_the_check(self):
        self.received(goal=True)
        self.record()
        self.assertFalse(base.denied(self.tool("create_goal")))
        self.assertFalse((self.folder / ".settings-check").exists())
        self.assertEqual((self.folder / ".settings-kept").read_text(), "first\n")
        self.assertTrue((self.folder / ".goal-restore").is_file())
        self.assertFalse(base.denied(self.tool()))

    def test_other_settings_run_nothing_and_the_goal_is_not_created(self):
        for name, change, said in (("model", {"model": "gpt-6.2-sol"}, "model"),
                                   ("effort", {"effort": "high"}, "effort"),
                                   ("approvals", {"approval_policy": "on-request"}, "approval"),
                                   ("sandbox", {"sandbox_policy": {"type": "read-only"}}, "sandbox"),
                                   ("an extra permission", {"network_sandbox_policy": {"mode": "open"}}, "")):
            with self.subTest(name):
                base.ContextHandoffTests.setUp(self)
                self.received(goal=True)
                self.record(**change)
                for tool in ("create_goal", "exec_command", "exec"):
                    result = self.tool(tool)
                    self.assertTrue(base.denied(result), result)
                    reason = result["hookSpecificOutput"]["permissionDecisionReason"]
                    self.assertIn("no tool call is run in this turn and the transferred Goal must not be created",
                                  reason)
                    self.assertIn(said, reason)
                    self.assertIn("`/resume session` and submit `/goal resume`", reason)
                self.assertTrue((self.folder / ".settings-check").is_file())
                self.assertFalse((self.folder / ".goal-restore").exists())
                self.assertIn("settings differ", (self.folder / ".goal-mismatch").read_text())
                patch.stopall()
                self.doCleanups()

    def test_a_later_turn_is_checked_by_its_own_record(self):
        self.received()
        self.record("first", effort="high")
        self.assertTrue(base.denied(self.tool()))
        self.record("second")
        self.assertFalse(base.denied(self.tool(turn="second")))
        self.assertFalse((self.folder / ".settings-check").exists())

    def test_it_holds_in_a_chat_with_handoff_off(self):
        self.received()
        (self.folder / ".off").write_text("")
        self.assertTrue(base.denied(self.tool()))

    def test_a_person_s_prompt_ends_the_check_and_a_worker_message_does_not(self):
        self.received()
        payload = self.payload(session_id=B, turn_id="first", prompt="x")
        handoff.end_settings_check(payload, self.root, "t1")  # the receiving turn itself
        self.assertTrue((self.folder / ".settings-check").is_file())
        with patch.object(handoff, "received_worker_message", return_value=True):
            handoff.end_settings_check(dict(payload, turn_id="second"), self.root, "t1")
        self.assertTrue((self.folder / ".settings-check").is_file())
        handoff.end_settings_check(dict(payload, turn_id="second", prompt="handoff status"), self.root, "t1")
        self.assertTrue((self.folder / ".settings-check").is_file())
        with patch.object(handoff, "received_worker_message", return_value=False):
            handoff.end_settings_check(dict(payload, turn_id="second", prompt="go on"), self.root, "t1")
        self.assertFalse((self.folder / ".settings-check").exists())

    def test_an_unreadable_record_runs_nothing(self):
        self.received()
        (self.folder / ".settings-check").write_text("{")
        self.assertTrue(base.denied(self.tool()))

    def test_a_chat_without_the_check_is_not_touched(self):
        self.start_step(self.root)
        self.assertEqual(self.tool(), {})


if __name__ == "__main__":
    unittest.main()
