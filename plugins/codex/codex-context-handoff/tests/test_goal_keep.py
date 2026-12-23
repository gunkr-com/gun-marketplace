"""0.6.8: an active Goal stays in its chat when a fresh chat could not take it.

Codex 0.179.0 opens new chats (also after /clear) without Goal tools while its model list offers a model with the
persistent reasoning effort, so a Goal paused for a fresh chat could never be recreated there. The plugin then arms
nothing: no tool call is held, the Goal is not touched, nothing is latched, and the chat is told once. A Goal that
Codex itself counts nothing for (a chat whose Goal feature is off) is treated the same way.

All Codex state here is synthetic: a model list, a Goal DB and transcripts in temporary directories.
"""

import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import test_context_handoff as base
import test_reliability as reliability
import test_start_check as start_check

handoff = base.handoff
OBJECTIVE, CREATED_MS = base.OBJECTIVE, base.CREATED_MS


def model(slug, *efforts, visibility="list"):
    return {"slug": slug, "visibility": visibility,
            "supported_reasoning_levels": [{"effort": effort, "description": ""} for effort in efforts]}


PERSISTENT = [model("gpt-6.2-sol", "low", "high"), model("gpt-6.3-astra", "high", "persistent")]
PLAIN = [model("gpt-6.2-sol", "low", "high"), model("gpt-6.3-astra", "high", "max")]


class GoalKeepTests(unittest.TestCase):
    for name in ("setUp", "eligible", "payload", "control", "meta", "write_events", "set_goal", "append", "consent",
                 "goal_turn", "pre", "gate_arm", "arm", "pause", "capture", "deliver", "transferred", "fresh_stop",
                 "helper_chat", "helper"):
        vars()[name] = getattr(base.GoalTransferTests, name)
    del name

    def models(self, models):
        """Codex's cached model list for this test (`models` may also be raw text or None for no file)."""
        cache = self.root / "models_cache.json"
        if models is None:
            cache.unlink(missing_ok=True)
        else:
            cache.write_text(models if isinstance(models, str) else json.dumps({"models": models}))
        environment = patch.dict(os.environ, {"CODEX_HANDOFF_MODELS_CACHE": str(cache)})
        environment.start()
        self.addCleanup(environment.stop)

    def stop(self, **fields):
        with self.eligible():
            return handoff.stop_hook(self.payload(**fields), self.root, "t1")

    def untouched(self, session="session"):
        """Nothing armed, nothing latched: a later turn may still transfer."""
        folder = self.root / session
        self.assertFalse(handoff.store_for(self.root, session, "turn").exists())
        for marker in (".goal-requested", ".goal-wait", ".goal-retry", ".goal-consent-wait"):
            self.assertFalse((folder / marker).exists(), marker)

    # --- what a fresh chat can take ---

    def test_the_model_list_decides_whether_a_fresh_chat_has_goal_tools(self):
        rollout = self.root / "home" / "sessions" / "2026" / "12" / "22" / "rollout-x.jsonl"
        rollout.parent.mkdir(parents=True)
        self.assertEqual(handoff.fresh_chat_goals(self.transcript), "yes")  # no Codex home and no list named
        # A real Codex home without its model list: unknown, never "no such model".
        self.assertEqual(handoff.fresh_chat_goals(rollout), "unknown")
        (rollout.parents[4] / "models_cache.json").write_text(json.dumps({"models": PERSISTENT}))
        self.assertEqual(handoff.fresh_chat_goals(rollout), "no")
        (rollout.parents[4] / "models_cache.json").write_text(json.dumps({"models": PLAIN}))
        self.assertEqual(handoff.fresh_chat_goals(rollout), "yes")
        for name, models, verdict in (
            ("offered", PERSISTENT, "no"),
            ("not offered", PLAIN, "yes"),
            ("empty list", [], "yes"),
            ("hidden from the picker", [model("gpt-x", "persistent", visibility="hide")], "yes"),
            ("the reserve model", [model("gpt-reserve", "persistent")], "yes"),
            ("no efforts listed", [{"slug": "gpt-x", "visibility": "list"}], "yes"),
            ("broken JSON", "{", "unknown"),
            ("no model list", json.dumps({"etag": "x"}), "unknown"),
            ("not a list", json.dumps({"models": {"gpt-x": {}}}), "unknown"),
            ("not a model", json.dumps({"models": ["gpt-x"]}), "unknown"),
            ("efforts of another shape", json.dumps({"models": [{"slug": "x", "visibility": "list",
                                                                  "supported_reasoning_levels": ["persistent"]}]}), "unknown"),
            ("missing file", None, "unknown"),
        ):
            with self.subTest(name):
                self.models(models)
                self.assertEqual(handoff.fresh_chat_goals(self.transcript), verdict)

    # --- a running Goal that a fresh chat could not take ---

    def test_gate_lets_the_tool_run_and_says_once_why_the_goal_stays(self):
        self.models(PERSISTENT)
        self.set_goal(token_budget=1_000_000)
        self.consent()
        self.goal_turn()
        first = self.pre()
        self.assertFalse(base.denied(first), first)
        self.assertNotIn("hookSpecificOutput", first)
        self.assertIn("opens new chats without Goal tools", first["systemMessage"])
        self.assertIn("The Goal is left as it is and no handoff is started", first["systemMessage"])
        self.assertNotIn("codex resume", first["systemMessage"])  # this Goal is running: nothing to recover
        self.untouched()
        self.assertEqual(self.pre("apply_patch"), {})  # told once; every later tool call just runs
        self.assertEqual(self.stop(), {})
        self.untouched()
        row = handoff.goal_state(str(self.transcript), "session")[1]
        self.assertEqual((row["status"], row["tokens_used"]), ("active", 175150))  # read only
        # Not latched: once new chats can take a Goal again, the same chat transfers as before.
        self.models(PLAIN)
        self.gate_arm()
        self.assertTrue((self.root / "session" / ".goal-requested").is_file())

    def test_stop_says_it_once_and_asks_for_nothing(self):
        self.models(PERSISTENT)
        self.set_goal()
        self.consent()
        self.goal_turn()
        first = self.stop()
        self.assertNotIn("decision", first)
        self.assertIn("Context handoff is waiting", first["systemMessage"])
        self.assertIn("Codex auto-compaction will handle context", first["systemMessage"])
        self.assertEqual(self.stop(), {})
        self.assertEqual(self.pre(), {})
        self.untouched()

    def test_it_comes_before_the_consent_message_and_needs_no_consent(self):
        self.models(PERSISTENT)
        self.set_goal()
        self.goal_turn()
        self.assertIn("opens new chats without Goal tools", self.stop()["systemMessage"])
        self.assertFalse((self.root / "session" / ".goal-consent-wait").exists())

    def test_an_unreadable_model_list_keeps_the_goal_too(self):
        for name, models in (("broken", "{"), ("missing", None)):
            with self.subTest(name):
                self.models(models)
                self.set_goal()
                self.consent()
                self.goal_turn()
                result = self.pre()
                self.assertFalse(base.denied(result))
                self.assertIn("models_cache.json) is missing or could not be read", result["systemMessage"])
                self.untouched()
                (self.root / "session" / ".goal-keep-unknown").unlink()

    def test_a_chat_that_is_off_or_not_the_foreground_codex_gets_no_message(self):
        self.models(PERSISTENT)
        self.set_goal()
        self.consent()
        self.goal_turn()
        with patch.object(handoff, "check_chat", return_value=(None, "not here")):
            self.assertEqual(self.pre(), {})
        self.control("handoff off")
        self.assertEqual(self.pre(), {})
        self.assertEqual(self.stop(), {})
        self.control("handoff on")
        self.assertIn("Context handoff is waiting", self.pre()["systemMessage"])

    def test_a_goal_that_is_not_active_is_handed_off_as_before(self):
        self.models(PERSISTENT)
        self.set_goal(status="paused")
        self.goal_turn(trigger="user")
        result = self.stop()
        self.assertEqual(result["decision"], "block")
        self.assertIn("Do not change it", result["reason"])
        self.assertEqual(json.loads(handoff.store_for(self.root, "session", "turn").read_text())["goal"]["mode"], "left")

    def test_no_goal_is_handed_off_as_before(self):
        self.models(PERSISTENT)
        self.goal_turn(trigger="user")
        self.assertTrue(base.denied(self.pre()))

    # --- a Goal row that Codex itself is not running (seen live with Codex 0.179.0) ---

    def dormant_goal(self, **fields):
        """An active row exactly as Codex wrote it when the Goal was set: nothing counted since."""
        self.set_goal(**{"tokens_used": 0, "time_used_seconds": 0, "updated_at_ms": CREATED_MS, **fields})

    def test_a_goal_codex_counts_nothing_for_is_not_asked_to_pause(self):
        # The chat was opened as a new chat in Codex 0.179: its Goal feature was off, the row came from outside,
        # and 0.6.7 denied a tool call for a transfer the chat had no tools for. The turn ended and nothing ran on.
        self.models(PLAIN)
        self.dormant_goal()
        self.consent()
        self.goal_turn(trigger="user")
        result = self.pre()
        self.assertFalse(base.denied(result), result)
        self.assertIn("the Goal tools may be missing in this chat", result["systemMessage"])
        self.assertIn("`codex resume session`", result["systemMessage"])
        self.untouched()
        self.assertEqual(self.pre(), {})
        self.assertEqual(self.stop(), {})
        self.untouched()

    def test_the_real_case_names_both_the_reason_and_the_way_back(self):
        self.models(PERSISTENT)
        self.dormant_goal()
        self.consent()
        self.goal_turn(trigger="user")
        message = self.pre()["systemMessage"]
        self.assertIn("opens new chats without Goal tools", message)
        self.assertIn("it may not be running here", message)
        self.assertIn("exit Codex and reopen it with `codex resume session`", message)
        self.untouched()

    def test_any_sign_of_a_running_goal_transfers_as_before(self):
        for name, goal, trigger in (
            ("a Goal turn", {}, "goal"),
            ("tokens counted", {"tokens_used": 1}, "user"),
            ("time counted", {"time_used_seconds": 1}, "user"),
            ("updated since", {"updated_at_ms": CREATED_MS + 1}, "user"),
        ):
            with self.subTest(name):
                self.models(PLAIN)
                self.dormant_goal(**goal)
                self.consent()
                self.goal_turn(trigger=trigger)
                self.gate_arm()
                for path in (self.root / "session").iterdir():
                    path.unlink()

    # --- asked for by hand ---

    def test_handoff_now_is_refused_with_the_reason_and_leaves_the_goal(self):
        self.models(PERSISTENT)
        self.set_goal()
        self.consent()
        self.goal_turn(trigger="user")
        with self.eligible():
            result = handoff.manual_hook(dict(self.payload(), prompt="handoff now"), self.root, "t1")
        self.assertEqual(result["decision"], "block")
        self.assertIn("no handoff was started: this chat's active Goal cannot move to a fresh chat", result["reason"])
        self.assertIn("The Goal was not changed and stays in this chat", result["reason"])
        self.assertIn("only after the Goal is cleared or complete", result["reason"])
        self.assertTrue(result["reason"].endswith("."))
        self.assertFalse(result["reason"].endswith(".."))
        self.untouched()
        self.assertEqual(handoff.goal_state(str(self.transcript), "session")[1]["status"], "active")

    def test_handoff_now_for_a_dormant_goal_says_how_to_get_the_tools_back(self):
        self.models(PERSISTENT)
        self.dormant_goal()
        self.consent()
        self.goal_turn(trigger="user")
        with self.eligible():
            reason = handoff.manual_hook(dict(self.payload(), prompt="handoff now"), self.root, "t1")["reason"]
        self.assertIn("exit Codex and reopen it with `codex resume session`", reason)
        self.assertTrue(reason.endswith("a resumed chat keeps them."))
        self.untouched()

    def test_the_transfer_helper_refuses_before_the_goal_is_touched(self):
        env = self.helper_chat(base.steer("pause the Goal and move it to a fresh chat"))
        (self.root / "home" / "models_cache.json").write_text(json.dumps({"models": PERSISTENT}))
        self.set_goal()
        self.consent()
        code, out, err = self.helper(env)
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn("the transfer was not armed: this chat's active Goal cannot move to a fresh chat", err)
        self.assertFalse(handoff.store_for(self.root, "session", "turn").exists())
        self.assertFalse((self.root / "session" / ".goal-requested").exists())

    # --- the turn is not asked to end early for a handoff that will not come ---

    def test_no_nudge_in_a_chat_whose_goal_stays(self):
        self.models(PERSISTENT)
        self.dormant_goal()
        self.goal_turn(trigger="user")
        with self.eligible():
            self.assertEqual(handoff.tool_hook(self.payload(), self.root, "t1"), {})
        self.models(PLAIN)
        self.goal_turn(turn="next", trigger="user")
        self.set_goal(status="paused")  # left alone by the handoff: the usual nudge
        with self.eligible():
            result = handoff.tool_hook(self.payload(turn_id="next"), self.root, "t1")
        self.assertIn("safe", result["hookSpecificOutput"]["additionalContext"])

    # --- the receiving chat ---

    def test_a_goal_the_fresh_chat_could_not_recreate_is_reported_with_the_way_back(self):
        self.transferred()
        self.deliver()
        self.assertEqual(self.fresh_stop()["decision"], "block")  # the one reminder, as before
        message = self.fresh_stop()["systemMessage"]
        self.assertIn("Goal not recreated in this chat; the Goal of chat session stays paused", message)
        self.assertIn("`codex resume session`, then submit `/goal resume` there", message)
        self.assertEqual((self.root / "fresh" / ".goal-mismatch").read_text(), "not recreated\n")
        self.assertEqual(self.fresh_stop(), {})


@reliability.own_tests_only
class GoalStartTests(start_check.StartCheckTests):
    """Work that starts in the receiving chat without the Goal it was to recreate is not a started handoff."""

    TRANSFER = {"source_session": "session", "objective": OBJECTIVE, "objective_sha256": handoff.digest(OBJECTIVE),
                "remaining": 100, "lineage": {}, "goal_id": "g", "created_at_ms": 1, "paused_at_ms": 2,
                "token_budget": 200}
    PAUSED = {"status": "paused", "goal_id": "g", "objective_sha256": handoff.digest(OBJECTIVE), "created_at_ms": 1,
              "updated_at_ms": 2, "token_budget": 200}
    RECREATED = {"status": "active", "goal_id": "n", "objective": OBJECTIVE, "token_budget": 100,
                 "objective_sha256": handoff.digest(OBJECTIVE), "created_at_ms": 5, "updated_at_ms": 5}

    def received_with_goal(self):
        self.source_goal = ("row", self.PAUSED)
        self.state.with_suffix(".goal.json").write_text(json.dumps(self.TRANSFER))
        self.receiving = lambda text: start_check.prompt_rows(text) + start_check.CALL
        with patch.object(handoff, "goal_consent", return_value={"since": "x"}), \
                patch.object(handoff, "goal_changed", return_value=None):
            self.run_received()

    def test_work_without_the_goal_is_not_recorded_as_started(self):
        self.received_with_goal()
        self.assertNotIn("work-started", self.stages())
        self.assertIn("the transferred Goal was not recreated", self.stages()["start-unconfirmed"]["why"])
        self.assertEqual(self.starts, [])  # the turn is not empty: no start prompt either
        self.assertTrue((self.root / "fresh" / ".goal-restore").is_file())  # the chat's own Stop check still runs

    def test_work_counts_once_the_goal_exists(self):
        self.after = [(5, lambda: setattr(self, "goal", ("row", self.RECREATED)))]
        self.received_with_goal()
        self.assertIn("work-started", self.stages())
        self.assertNotIn("start-unconfirmed", self.stages())

    def test_a_chat_that_gave_up_on_the_goal_is_not_started_either(self):
        def give_up():
            (self.root / "fresh" / ".goal-restore").unlink()
            (self.root / "fresh" / ".goal-mismatch").write_text("not recreated\n")
        self.after = [(3, give_up)]
        self.received_with_goal()
        self.assertNotIn("work-started", self.stages())
        self.assertIn("was not recreated", self.stages()["start-unconfirmed"]["why"])

    def test_a_handoff_without_a_goal_starts_as_before(self):
        self.receiving = lambda text: start_check.prompt_rows(text) + start_check.CALL
        self.run_received()
        self.assertIn("work-started", self.stages())


if __name__ == "__main__":
    unittest.main()
