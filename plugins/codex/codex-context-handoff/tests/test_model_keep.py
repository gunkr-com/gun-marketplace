"""0.6.8: the switch keeps the original chat's model and Persistent mode in the fresh chat (hooks/persistent_mode.py).

Whole handoffs with the real hook script and the fake `hc`, as in test_e2e: the model command is typed once into the
fresh, empty chat before the continuation, and a command Codex does not confirm stops the handoff instead of letting
it continue on another model. The step's own rules are tested in test_persistent_mode.
"""

import json
import unittest
from pathlib import Path

import fake_hc
import test_e2e as e2e

COMMAND = "/model gpt-6.3-astra --reasoning=persistent"


class ModelKeepTests(unittest.TestCase):
    setUp = e2e.EndToEndTests.setUp
    write_world = e2e.EndToEndTests.write_world
    world = e2e.EndToEndTests.world
    hook = e2e.EndToEndTests.hook
    capture = e2e.EndToEndTests.capture
    herdr_send = e2e.EndToEndTests.herdr_send
    ledger = e2e.EndToEndTests.ledger
    wait_for = e2e.EndToEndTests.wait_for
    log = e2e.EndToEndTests.log
    finished = e2e.EndToEndTests.finished

    def last_turn(self, model, effort):
        """The original chat's last turn as Codex records its model and reasoning effort."""
        with open(self.transcripts["src"], "a", encoding="utf-8") as stream:
            stream.write(json.dumps({"type": "turn_context", "payload": {
                "turn_id": "turn", "model": model, "effort": effort}}) + "\n")

    def sends(self):
        return [call[-1] for call in self.world()["calls"] if call[0] == "send"]

    def test_persistent_mode_is_typed_once_before_the_continuation(self):
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(self.finished)
        self.assertEqual(self.state.with_suffix(".received").read_text(), "fresh\n", self.log())
        sends = self.sends()
        self.assertEqual(sends[0], COMMAND, self.log())
        self.assertTrue(sends[1].startswith(f"Codex Context Handoff: src turn {e2e.NONCE}"))
        world = self.world()
        self.assertEqual(world["model_commands"], [{"session": "fresh", "text": COMMAND}])
        self.assertEqual([a["session"] for a in world["accepted"]], ["fresh"])  # the command reached no model
        ledger = self.ledger()
        self.assertEqual(ledger["model"]["outcome"], "confirmed")
        self.assertEqual(ledger["stages"]["model-kept"]["outcome"], "confirmed")
        self.assertIn("Codex confirmed gpt-6.3-astra persistent", self.log())

    def untouched(self, model, effort):
        self.last_turn(model, effort)
        self.capture()
        self.wait_for(self.finished)
        self.assertEqual(self.state.with_suffix(".received").read_text(), "fresh\n", self.log())
        self.assertNotIn("model_commands", self.world())
        self.assertNotIn("model", self.ledger())
        self.assertNotIn("model-kept", self.ledger()["stages"])

    def test_another_effort_types_nothing(self):
        self.untouched("gpt-6.3-astra", "high")

    def test_another_model_types_nothing(self):
        self.untouched("gpt-6.2-sol", "persistent")

    def unconfirmed(self, reply):
        world = self.world()
        world["model_reply"] = reply
        self.write_world(world)
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        # The switch process shows or keeps its notice after it closed the handoff; wait for it to end.
        self.wait_for(lambda: self.finished() and "failure notice" in self.log())
        self.assertFalse(self.state.with_suffix(".received").exists(), self.log())
        closed = self.state.with_suffix(".closed").read_text()
        self.assertIn("could not be switched to gpt-6.3-astra in Persistent mode", closed)
        self.assertIn(f"type `{COMMAND}` in the fresh chat yourself", closed)
        world = self.world()
        self.assertEqual(len(world["model_commands"]), 1)  # never typed again
        self.assertEqual(world["accepted"], [])  # no continuation followed on another model
        self.assertFalse(any(text.startswith("Codex Context Handoff: src") for text in self.sends()))
        ledger = self.ledger()
        self.assertEqual(ledger["model"]["outcome"], "unconfirmed")
        self.assertIn("model-unconfirmed", ledger["stages"])
        # The notice names the command, whether it was shown at once or waits for the next hook.
        waiting = self.data / "t1.notice"
        shown = waiting.read_text() if waiting.exists() else json.dumps(world["hook_runs"])
        self.assertIn(COMMAND, shown, self.log())

    def test_a_refused_command_stops_the_handoff_without_a_silent_fallback(self):
        self.unconfirmed("refuse")

    def test_an_unanswered_command_stops_the_handoff_too(self):
        self.unconfirmed("silent")

    def test_a_retry_after_a_held_worker_message_does_not_type_the_command_twice(self):
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(lambda: "cleared" in self.ledger().get("stages", {}))
        self.herdr_send(e2e.WORKER)  # held in the fresh chat: the switch settles again in the same chat
        self.wait_for(self.finished)
        self.assertEqual(self.state.with_suffix(".received").read_text(), "fresh\n", self.log())
        world = self.world()
        self.assertEqual(len(world["model_commands"]), 1, self.log())
        self.assertEqual(sum(1 for call in world["calls"] if call[0] == "keys"), 1)
        self.assertEqual(self.ledger()["model"]["outcome"], "confirmed")
        self.assertTrue(Path(self.state.with_suffix(".held.jsonl")).is_file())

    def typed(self):
        return len(self.world().get("model_commands", [])) == 1

    def test_a_worker_message_held_while_the_model_is_switched_is_retried(self):
        # The step takes several seconds after the command is typed; a worker message in that time is held,
        # and the switch settles again instead of stopping without a continuation.
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(self.typed)
        self.herdr_send(e2e.WORKER)
        self.wait_for(self.finished)
        self.assertEqual(self.state.with_suffix(".received").read_text(), "fresh\n", self.log())
        world = self.world()
        self.assertEqual(len(world["model_commands"]), 1, self.log())  # found in the ledger, not typed again
        self.assertEqual(sum(1 for call in world["calls"] if call[0] == "keys"), 1)  # one /clear
        self.assertEqual([a["session"] for a in world["accepted"]], ["fresh"])
        self.assertEqual(self.ledger()["model"]["outcome"], "confirmed")
        self.assertEqual(len(Path(self.state.with_suffix(".held.jsonl")).read_text().splitlines()), 1)
        self.assertIn("A Herdr worker message arrived and was held", self.log())

    def test_a_person_s_prompt_while_the_model_is_switched_still_stops_the_handoff(self):
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(self.typed)
        self.herdr_send("what is taking so long?")
        self.wait_for(self.finished)
        self.assertFalse(self.state.with_suffix(".received").exists(), self.log())
        self.assertTrue(self.state.with_suffix(".cancelled").is_file(), self.log())
        self.assertFalse(any(text.startswith("Codex Context Handoff: src") for text in self.sends()))
        self.assertEqual(len(self.world()["model_commands"]), 1)

    def test_a_draft_while_the_model_is_switched_still_stops_the_handoff(self):
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(self.typed)
        with fake_hc.World(self.env["FAKE_HC_WORLD"]) as world:
            world["screen"] = world["screen"].replace(fake_hc.PLACEHOLDER, "› half a thought")
        self.wait_for(self.finished)
        self.assertFalse(self.state.with_suffix(".received").exists(), self.log())
        self.assertFalse(any(text.startswith("Codex Context Handoff: src") for text in self.sends()))
        self.assertEqual(len(self.world()["model_commands"]), 1)
        self.assertNotIn("was held", self.state.with_suffix(".closed").read_text())

    def test_a_worker_message_left_at_the_prompt_is_never_typed_over(self):
        # Herdr pasted a worker message that is not submitted yet. The wait after /clear lets that pass for its
        # hook to decide; the model step and the continuation must not type on top of it.
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(self.typed)
        with fake_hc.World(self.env["FAKE_HC_WORLD"]) as world:
            world["screen"] = world["screen"].replace(fake_hc.PLACEHOLDER, "› " + e2e.WORKER)
        self.wait_for(self.finished)
        self.assertFalse(self.state.with_suffix(".received").exists(), self.log())
        self.assertFalse(any(text.startswith("Codex Context Handoff: src") for text in self.sends()))
        self.assertEqual(len(self.world()["model_commands"]), 1)
        self.assertIn("a Herdr worker message is at its prompt", self.state.with_suffix(".closed").read_text())

    def test_the_model_command_submitted_as_a_prompt_is_blocked(self):
        # A draft typed between the last check and the command turns "/model ..." into an ordinary prompt.
        world = self.world()
        world["model_reply"] = "silent"  # the command stays unconfirmed while the mixed prompt arrives
        self.write_world(world)
        self.last_turn("gpt-6.3-astra", "persistent")
        self.capture()
        self.wait_for(self.typed)
        mixed = "wait " + COMMAND
        self.herdr_send(mixed)
        self.wait_for(self.finished)
        world = self.world()
        self.assertEqual(world["accepted"], [], self.log())  # it reached no model
        run = next(run for run in world["hook_runs"] if run["prompt"] == mixed)
        result = json.loads(run["stdout"])
        self.assertEqual(result["decision"], "block")
        self.assertIn("its model command arrived mixed with other text", result["reason"])
        self.assertIn(f"type `{COMMAND}` yourself", result["reason"])
        self.assertIn("the model command arrived mixed with other text",
                      self.state.with_suffix(".cancelled").read_text())
        self.assertFalse(self.state.with_suffix(".received").exists())
        self.assertFalse(any(text.startswith("Codex Context Handoff: src") for text in self.sends()))

    def test_the_command_text_in_a_prompt_cancels_as_usual_once_the_step_is_not_pending(self):
        # Without a typed command of this handoff, a prompt that quotes it is a person's prompt like any other.
        self.last_turn("gpt-6.2-sol", "high")
        world = self.world()
        world["hook_delay"] = 0
        self.write_world(world)
        self.capture()
        self.wait_for(lambda: "cleared" in self.ledger().get("stages", {}))
        quoted = "what does " + COMMAND + " do?"
        self.herdr_send(quoted)
        self.wait_for(self.finished)
        world = self.world()
        self.assertEqual([a["prompt"] for a in world["accepted"]], [quoted])
        self.assertTrue(self.state.with_suffix(".cancelled").is_file())


if __name__ == "__main__":
    unittest.main()
