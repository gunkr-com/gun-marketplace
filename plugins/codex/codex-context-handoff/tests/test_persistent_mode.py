"""Persistent mode across a handoff: only after a last turn on gpt-6.3-astra in Persistent mode, typed once into the
verified fresh chat, and never taken as done without Codex's own confirmation.

The terminal, Herdr and the clock are scripted; nothing here reaches a real Codex or Herdr. The screens follow what
Codex 0.179.0 showed in an isolated chat (texts synthetic).
"""

import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PLUGIN = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("persistent_mode", PLUGIN / "hooks" / "persistent_mode.py")
mode = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mode)

PLACEHOLDER = "› Ask Codex to do anything"
TEXT_APPEARED = "Text appeared in the composer"
CANCELLED = "Handoff was cancelled (a prompt was submitted or the handoff was turned off)"
HEADER = "\n  >_ OpenAI Codex (v0.179.0)\n     /work\n  permissions: YOLO mode\n"
STATUS = "  weekly 45% left · Full Access · GPT-6.2-Sol high · Context 0% used\n  ← for agents · ? for shortcuts"
OTHER = "• Model changed to gpt-6.2-sol high for this session only"
UNAVAILABLE = "■ Model 'gpt-6.3-astra' is unavailable. Use /model to see available models."
STARTING = "■ Session is still starting; try /model again in a moment."
ASTRA = ("gpt-6.3-astra", "persistent")
MISSING = object()


def screen(*cells, prompt=PLACEHOLDER, status=STATUS):
    """A chat's screen: its header, one history cell after another, the composer and the status lines."""
    return HEADER + "".join(f"\n{cell}\n" for cell in cells) + f"\n\n{prompt}\n\n{status}\n"


def turn_context(model, effort=MISSING, **payload):
    payload = {"turn_id": "turn", "cwd": "/work", "model": model, "summary": "auto", **payload}
    if effort is not MISSING:
        payload["effort"] = effort
    return {"type": "turn_context", "payload": payload}


def settings(model, effort):
    return {"type": "event_msg", "payload": {"type": "thread_settings_applied", "thread_settings": {
        "model": model, "reasoning_effort": effort}}}


def message(text):
    return {"type": "response_item", "payload": {"type": "message", "role": "user",
                                                 "content": [{"type": "input_text", "text": text}]}}


class Clock:
    """Time that passes only while the code under test sleeps."""

    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now

    def time(self):
        return 1_800_000_000.0 + self.now

    def sleep(self, seconds):
        self.now += seconds


def confirm(chat):
    chat.add(mode.CONFIRMATION)
    return {"started": False, "status": "idle", "turn": chat.turn}


def nothing(chat):
    return {"started": False, "status": "idle", "turn": chat.turn}


def answers(cell):
    def answer(chat):
        chat.add(cell)
        return {"started": False, "status": "idle", "turn": chat.turn}
    return answer


class Chat:
    """The fresh chat on its terminal. `later[n]` changes it just before the n-th look after the first view."""

    def __init__(self, *cells, status="idle", on_send=confirm):
        self.cells, self.prompt, self.status, self.turn = list(cells), PLACEHOLDER, status, 7
        self.readable = self.there = True
        self.cancelled = False
        self.on_send = [on_send] if callable(on_send) else list(on_send)
        self.sent, self.saved, self.logged, self.later = [], [], [], {}
        self.looks = self.checks = 0

    def add(self, cell):
        self.cells.append(cell)

    def set(self, **fields):
        for name, value in fields.items():
            setattr(self, name, value)

    def view(self):
        return self.status, self.turn, 1234, screen(*self.cells, prompt=self.prompt) if self.readable else None

    def look(self):
        self.looks += 1
        change = self.later.pop(self.looks, None)
        if change:
            change(self)
        return self.view() if self.there else None

    def check(self, view):
        """The caller's judgment of the fresh chat, reduced to what these tests script."""
        self.checks += 1
        if self.cancelled:
            return CANCELLED
        prompts = [line.rstrip() for line in view[3].splitlines() if line.startswith("›")]
        return None if prompts and prompts[-1] == PLACEHOLDER else TEXT_APPEARED

    def send(self, text, guard):
        self.sent.append((text, tuple(guard)))
        answer = self.on_send.pop(0) if len(self.on_send) > 1 else self.on_send[0]
        return answer(self)


class Case(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.clock = Clock()
        clock = patch.object(mode, "time", self.clock)
        clock.start()
        self.addCleanup(clock.stop)

    def transcript(self, *rows, name="rollout.jsonl", raw=b""):
        path = Path(self.folder.name) / name
        path.write_bytes(b"".join(json.dumps(row).encode() + b"\n" for row in rows) + raw)
        return str(path)

    def source(self, model="gpt-6.3-astra", effort="persistent"):
        return self.transcript(turn_context("gpt-6.2-sol", "high"), message("first"), turn_context(model, effort))

    def apply(self, chat, transcript=None, saved=None, **more):
        return mode.apply(transcript or self.source(), chat.view(), look=chat.look, check=chat.check, send=chat.send,
                          saved=saved, save=chat.saved.append, log=chat.logged.append, **more)


class SourceMode(Case):
    def test_the_last_turn_decides(self):
        rows = [turn_context("gpt-6.2-sol", "high"), message("a"), turn_context(*ASTRA), message("b")]
        self.assertEqual(mode.source_mode(self.transcript(*rows)), ASTRA)
        self.assertTrue(mode.wanted(self.transcript(*rows)))
        # The mode a chat once had is not carried over when its last turn ran on something else.
        back = self.transcript(turn_context(*ASTRA), message("a"), turn_context("gpt-6.2-sol", "high"), message("b"))
        self.assertEqual(mode.source_mode(back), ("gpt-6.2-sol", "high"))
        self.assertFalse(mode.wanted(back))

    def test_only_the_model_in_persistent_mode(self):
        for model, effort in (("gpt-6.3-astra", "high"), ("gpt-6.3-astra", "ultra"), ("gpt-6.3-astra", None),
                              ("gpt-6.3-astra", MISSING), ("gpt-6.2-sol", "persistent"), ("gpt-6.3-astra-mini", "persistent"),
                              ("GPT-6.3-Astra", "persistent"), ("gpt-6.3-astra", "Persistent"), ("gpt-6.3-astra", " persistent")):
            with self.subTest(model=model, effort=effort):
                self.assertFalse(mode.wanted(self.transcript(turn_context(model, effort))))

    def test_a_selection_after_the_last_turn_does_not_count(self):
        # Selected, but no turn ran with it: only a turn's own record is carried over, in either direction.
        self.assertFalse(mode.wanted(self.transcript(turn_context("gpt-6.2-sol", "high"), settings(*ASTRA))))
        self.assertTrue(mode.wanted(self.transcript(turn_context(*ASTRA), settings("gpt-6.2-sol", "high"))))

    def test_unknown_is_not_wanted(self):
        self.assertIsNone(mode.source_mode(self.transcript()))
        self.assertIsNone(mode.source_mode(self.transcript(message("no turn yet"), settings(*ASTRA))))
        self.assertIsNone(mode.source_mode(str(Path(self.folder.name) / "missing.jsonl")))
        self.assertIsNone(mode.source_mode(None))
        self.assertIsNone(mode.source_mode(self.folder.name))
        self.assertFalse(mode.wanted(None))

    def test_a_broken_last_turn_never_falls_back_to_an_earlier_one(self):
        good = turn_context(*ASTRA)
        broken = (
            b'{"type":"turn_context","payload":{"model":"gpt-6.2-sol","eff',  # cut off while being written
            b'["turn_context", {"model": "gpt-6.2-sol"}]\n',
            b'"turn_context"\n',
            b'{"type":"turn_context","payload":["gpt-6.2-sol","high"]}\n',
            b'{"type":"turn_context","payload":null}\n',
            b'{"type":"turn_context"}\n',
            b'{"type":"turn_context","payload":{"model":7,"effort":"persistent"}}\n',
            b'{"type":"turn_context","payload":{"model":"gpt-6.3-astra","effort":["persistent"]}}\n',
            b'{"type":"turn_context","payload":{"effort":"persistent"}}\n',
        )
        for raw in broken:
            with self.subTest(raw=raw):
                self.assertIsNone(mode.source_mode(self.transcript(good, message("a"), raw=raw)))
                self.assertFalse(mode.wanted(self.transcript(good, message("a"), raw=raw)))

    def test_rows_that_only_mention_the_type(self):
        # Quoted in a message the type is escaped; as another row's own value it is skipped, not taken for a turn.
        rows = [turn_context(*ASTRA), message('the row {"type":"turn_context","payload":{"model":"gpt-6.2-sol"}}'),
                {"type": "event_msg", "payload": {"type": "note", "about": "turn_context", "model": "gpt-6.2-sol"}}]
        self.assertEqual(mode.source_mode(self.transcript(*rows)), ASTRA)

    def test_a_last_turn_far_from_the_end(self):
        rows = [turn_context("gpt-6.2-sol", "high"), turn_context(*ASTRA)] + [message("x" * 900)] * 40
        path = self.transcript(*rows)
        self.assertEqual(mode.source_mode(path, tail=2048), ASTRA)
        # A window that starts inside the row itself reads on, further back, instead of misreading the fragment.
        data = Path(path).read_bytes()
        row = data.rindex(b'{"type": "turn_context"')
        for inside in range(1, 12):
            self.assertEqual(mode.source_mode(path, tail=len(data) - row - inside), ASTRA)
        self.assertIsNone(mode.source_mode(self.transcript(*[message("x" * 900)] * 40, name="none.jsonl"), tail=2048))


class Screens(Case):
    def test_the_measured_screen(self):
        shown = screen(mode.CONFIRMATION).replace(PLACEHOLDER, "\n" * 100 + "  Local  ⌃x b cycle\n\n\n" + PLACEHOLDER)
        self.assertTrue(mode.confirmed_on(shown))
        self.assertEqual(mode.confirmations(shown), 1)
        self.assertEqual(mode.identity(shown)[-1], PLACEHOLDER)
        self.assertFalse(mode.own_echo(shown))
        self.assertFalse(mode.confirmed_on(screen()))

    def test_a_narrow_terminal_wraps_the_confirmation(self):
        for wrapped in ("• Model changed to gpt-6.3-astra persistent\n  for this session only",
                        "• Model changed to gpt-\n  6.3-astra persistent for\n  this session only"):
            self.assertTrue(mode.confirmed_on(screen(wrapped)))

    def test_only_codexs_own_cell_confirms(self):
        told = mode.CONFIRMATION[2:]
        for cells in (
            ("• The log said: " + told,),  # an answer that quotes it
            (mode.CONFIRMATION + " (not really)",),
            ("› <hc from=\"t9 worker\">" + mode.CONFIRMATION + "</hc>",),  # a held worker message
            ("  " + mode.CONFIRMATION,),
            (mode.CONFIRMATION.replace("persistent", "high"),),
            (mode.CONFIRMATION.replace("gpt-6.3-astra", "gpt-6.2-sol"),),
            (mode.CONFIRMATION.replace("for this session only", "as your default"),),
        ):
            with self.subTest(cells=cells):
                self.assertFalse(mode.confirmed_on(screen(*cells)))
        # Typed into the composer it is a draft, not history.
        self.assertFalse(mode.confirmed_on(screen(prompt="› " + mode.CONFIRMATION)))

    def test_a_later_selection_ends_the_confirmation(self):
        self.assertFalse(mode.confirmed_on(screen(mode.CONFIRMATION, OTHER)))
        self.assertTrue(mode.confirmed_on(screen(OTHER, mode.CONFIRMATION)))
        # An error after it selected nothing.
        self.assertTrue(mode.confirmed_on(screen(mode.CONFIRMATION, UNAVAILABLE)))

    def test_refusals_are_new_error_lines(self):
        self.assertIsNone(mode.refusal(screen(mode.CONFIRMATION), screen()))
        self.assertEqual(mode.refusal(screen(UNAVAILABLE), screen()), "refused")
        self.assertEqual(mode.refusal(screen(STARTING), screen()), "starting")
        self.assertIsNone(mode.refusal(screen(UNAVAILABLE), screen(UNAVAILABLE)))  # already there before the command
        self.assertEqual(mode.refusal(screen(UNAVAILABLE, STARTING), screen(UNAVAILABLE)), "starting")

    def test_the_command_in_the_composer(self):
        for typed in ("/", "/model", mode.COMMAND[:30], mode.COMMAND):
            self.assertTrue(mode.own_echo(screen(prompt=f"› {typed}")))
        for typed in ("hello", "/model gpt-6.2-sol", mode.COMMAND + " and more", "/clear"):
            self.assertFalse(mode.own_echo(screen(prompt=f"› {typed}")))


class Apply(Case):
    def test_the_command_is_codexs_own(self):
        self.assertEqual(mode.COMMAND, "/model gpt-6.3-astra --reasoning=persistent")
        self.assertEqual(mode.CONFIRMATION, "• Model changed to gpt-6.3-astra persistent for this session only")

    def test_any_other_mode_types_nothing(self):
        for model, effort in (("gpt-6.2-sol", "high"), ("gpt-6.2-sol", "persistent"), ("gpt-6.3-astra", "high"),
                              ("gpt-6.3-astra", None)):
            with self.subTest(model=model, effort=effort):
                chat = Chat()
                view = chat.view()
                result = mode.apply(self.source(model, effort), view, look=chat.look, check=chat.check, send=chat.send,
                                    save=chat.saved.append, log=chat.logged.append)
                self.assertEqual(result.outcome, "not-needed")
                self.assertIs(result.view, view)
                self.assertEqual((chat.sent, chat.saved, chat.logged, chat.looks, chat.checks), ([], [], [], 0, 0))
        chat = Chat()
        self.assertEqual(self.apply(chat, transcript=str(Path(self.folder.name) / "gone.jsonl")).outcome, "not-needed")
        self.assertEqual(chat.sent, [])

    def test_confirmed(self):
        chat = Chat()
        began = self.clock.now
        result = self.apply(chat)
        self.assertEqual(result.outcome, "confirmed")
        self.assertEqual(chat.sent, [(mode.COMMAND, ("--if", "idle"))])
        self.assertTrue(mode.confirmed_on(result.view[3]))
        self.assertEqual(result.view[:2], ("idle", 7))
        self.assertGreaterEqual(self.clock.now - began, mode.SETTLE)  # only after the chat stayed so
        self.assertLess(self.clock.now - began, mode.SETTLE + 1.0)
        last = chat.saved[-1]
        self.assertEqual((last["outcome"], last["sends"], last["command"], last["turn"]), ("confirmed", 1, mode.COMMAND, 7))
        # The record of the intent is saved before anything is typed.
        self.assertEqual(chat.saved[0]["sends"], 1)
        self.assertNotIn("sent_at", chat.saved[0])
        self.assertIsNone(chat.saved[0]["outcome"])

    def test_only_reads_the_transcript_and_writes_nothing(self):
        source, chat = self.source(), Chat()
        files = lambda: sorted((path.name, path.stat().st_size, path.stat().st_mtime_ns)
                               for path in Path(self.folder.name).iterdir())
        before = files()
        # Without `save` nothing is kept at all; the transcript is read and left as it was.
        result = mode.apply(source, chat.view(), look=chat.look, check=chat.check, send=chat.send, log=chat.logged.append)
        self.assertEqual((result.outcome, len(chat.sent)), ("confirmed", 1))
        self.assertEqual(files(), before)

    def test_done_only_with_the_callers_word(self):
        chat = Chat(status="done")
        with self.assertRaisesRegex(mode.Stop, "not at rest"):
            self.apply(chat)
        self.assertEqual(chat.sent, [])
        # After a held worker message Codex reports done; Herdr's idle guard would refuse it, so none is passed.
        chat = Chat(status="done")
        self.assertEqual(self.apply(chat, done_ok=True).outcome, "confirmed")
        self.assertEqual(chat.sent, [(mode.COMMAND, ())])

    def test_not_typed_into_a_chat_that_is_not_at_rest(self):
        for change in ({"status": "working"}, {"status": "blocked"}, {"status": None}, {"readable": False}):
            with self.subTest(change=change):
                chat = Chat()
                chat.set(**change)
                with self.assertRaisesRegex(mode.Stop, "not at rest"):
                    self.apply(chat)
                self.assertEqual((chat.sent, chat.saved), ([], []))

    def test_a_problem_before_typing_stops_with_the_callers_words(self):
        for change, words in (({"prompt": "› my own draft"}, TEXT_APPEARED), ({"cancelled": True}, "Handoff was cancelled")):
            with self.subTest(change=change):
                chat = Chat()
                chat.set(**change)
                with self.assertRaises(mode.Stop) as stopped:
                    self.apply(chat)
                self.assertTrue(str(stopped.exception).startswith(words))
                self.assertNotIsInstance(stopped.exception, mode.Unconfirmed)
                self.assertEqual((chat.sent, chat.saved), ([], []))

    def test_text_that_stays_in_the_composer_stops(self):
        chat = Chat()
        chat.later[3] = lambda chat: chat.set(prompt="› someone types here")
        with self.assertRaises(mode.Stop) as stopped:
            self.apply(chat)
        self.assertTrue(str(stopped.exception).startswith(TEXT_APPEARED))  # the caller traces such text by this
        self.assertEqual(len(chat.sent), 1)
        self.assertNotEqual(chat.saved[-1].get("outcome"), "confirmed")

    def test_a_passing_frame_is_waited_out(self):
        chat = Chat()
        chat.later[2] = lambda chat: chat.set(prompt="› x")
        chat.later[5] = lambda chat: chat.set(prompt=PLACEHOLDER)
        began = self.clock.now
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        self.assertEqual(len(chat.sent), 1)
        # The chat has to stay at rest for SETTLE again, counted from after the frame.
        self.assertGreaterEqual(self.clock.now - began, 4 * mode.POLL + mode.SETTLE)

    def test_the_typed_command_may_show_until_codex_runs_it(self):
        def typed(chat):
            chat.set(prompt=f"› {mode.COMMAND}")
            return nothing(chat)
        chat = Chat(on_send=typed)
        chat.later[4] = lambda chat: (chat.set(prompt=PLACEHOLDER), chat.add(mode.CONFIRMATION))
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        # Left there, it was never submitted: stop, and never type over it.
        chat = Chat(on_send=typed)
        with self.assertRaisesRegex(mode.Stop, "left unsubmitted in the composer"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)

    def test_a_turn_means_it_was_taken_as_a_prompt(self):
        chat = Chat(on_send=lambda chat: {"started": True, "status": "working", "turn": chat.turn})
        with self.assertRaisesRegex(mode.Stop, "started a turn"):
            self.apply(chat)
        self.assertEqual((len(chat.sent), chat.looks), (1, 0))
        chat = Chat()
        chat.later[3] = lambda chat: chat.set(turn=8)
        with self.assertRaisesRegex(mode.Stop, r"another turn while the model was switched \(7 to 8\)"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)

    def test_the_terminal_changed_hands(self):
        chat = Chat()
        chat.later[2] = lambda chat: chat.set(there=False)
        with self.assertRaisesRegex(mode.Stop, "no longer runs the original Codex"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)

    def test_a_cancellation_while_waiting_stops(self):
        chat = Chat(on_send=nothing)
        chat.later[4] = lambda chat: chat.set(cancelled=True)
        with self.assertRaises(mode.Stop) as stopped:
            self.apply(chat)
        self.assertTrue(str(stopped.exception).startswith("Handoff was cancelled"))
        self.assertNotIsInstance(stopped.exception, mode.Unconfirmed)
        self.assertEqual(len(chat.sent), 1)

    def test_a_refusal_is_never_a_quiet_fallback(self):
        chat = Chat(on_send=answers(UNAVAILABLE))
        began = self.clock.now
        with self.assertRaises(mode.Unconfirmed) as stopped:
            self.apply(chat)
        self.assertIn("Codex answered the command with an error", str(stopped.exception))
        self.assertIn("the continuation was not sent", str(stopped.exception))
        self.assertNotIn("unavailable", str(stopped.exception))  # a fixed phrase, never the screen's text
        self.assertEqual(len(chat.sent), 1)
        self.assertLess(self.clock.now - began, mode.CONFIRM_WAIT)  # an answer is not waited out
        self.assertEqual((chat.saved[-1]["outcome"], chat.saved[-1]["why"]), ("unconfirmed", "refused"))

    def test_no_confirmation_is_not_taken_for_one(self):
        chat = Chat(on_send=nothing)
        began = self.clock.now
        with self.assertRaisesRegex(mode.Unconfirmed, "showed no confirmation within 10s"):
            self.apply(chat)
        self.assertGreaterEqual(self.clock.now - began, mode.CONFIRM_WAIT)
        self.assertEqual(len(chat.sent), 1)
        self.assertEqual((chat.saved[-1]["outcome"], chat.saved[-1]["why"]), ("unconfirmed", "silent"))

    def test_another_selection_is_not_a_confirmation(self):
        chat = Chat(on_send=answers(OTHER))
        with self.assertRaises(mode.Unconfirmed):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)

    def test_an_old_confirmation_does_not_cover_a_new_refusal(self):
        # The chat already shows a confirmation this handoff has no record of; the command is then refused.
        chat = Chat(mode.CONFIRMATION, on_send=answers(UNAVAILABLE))
        with self.assertRaisesRegex(mode.Unconfirmed, "answered the command with an error"):
            self.apply(chat)
        chat = Chat(mode.CONFIRMATION, on_send=nothing)
        with self.assertRaisesRegex(mode.Unconfirmed, "showed no confirmation"):
            self.apply(chat)
        # Only one that the history gained after the command counts.
        chat = Chat(mode.CONFIRMATION)
        result = self.apply(chat)
        self.assertEqual((result.outcome, mode.confirmations(result.view[3]), len(chat.sent)), ("confirmed", 2, 1))

    def test_herdr_refusing_or_failing_the_send(self):
        def refuse(chat):
            raise subprocess.CalledProcessError(10, ["hc", "send"], output='{"error": "status_mismatch"}')
        chat = Chat(on_send=refuse)
        with self.assertRaises(mode.Unconfirmed):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)
        self.assertEqual(chat.saved[-1]["result"], {"error": "CalledProcessError", "code": 10})

        def slow(chat):  # Herdr gave no answer in time, but the command did run
            chat.later[chat.looks + 3] = lambda chat: chat.add(mode.CONFIRMATION)
            raise subprocess.TimeoutExpired(["hc", "send"], mode.SEND_TIMEOUT)
        chat = Chat(on_send=slow)
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        self.assertEqual(len(chat.sent), 1)
        self.assertEqual(chat.saved[-1]["result"], {"error": "TimeoutExpired", "code": None})

    def test_still_starting_is_typed_once_more_and_no_more(self):
        chat = Chat(on_send=[answers(STARTING), confirm])
        result = self.apply(chat)
        self.assertEqual((result.outcome, len(chat.sent), chat.saved[-1]["sends"]), ("confirmed", 2, 2))
        self.assertEqual({sent for sent in chat.sent}, {(mode.COMMAND, ("--if", "idle"))})
        chat = Chat(on_send=answers(STARTING))
        with self.assertRaisesRegex(mode.Unconfirmed, "kept answering that the session was still starting"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), mode.MAX_SENDS)
        self.assertEqual(mode.MAX_SENDS, 2)
        # Text that appears before the second try stops it.
        chat = Chat(on_send=answers(STARTING))
        chat.later[12] = lambda chat: chat.set(prompt="› typing now")
        with self.assertRaises(mode.Stop) as stopped:
            self.apply(chat)
        self.assertTrue(str(stopped.exception).startswith(TEXT_APPEARED))
        self.assertEqual(len(chat.sent), 1)

    def test_any_other_refusal_is_not_typed_again(self):
        chat = Chat(on_send=[answers(UNAVAILABLE), confirm])
        with self.assertRaises(mode.Unconfirmed):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)

    def test_a_busy_or_unreadable_chat(self):
        def busy(chat):
            chat.set(status="working")
            chat.later[chat.looks + 6] = lambda chat: (chat.set(status="idle"), chat.add(mode.CONFIRMATION))
            return nothing(chat)
        self.assertEqual(self.apply(Chat(on_send=busy)).outcome, "confirmed")
        chat = Chat(on_send=lambda chat: (chat.set(status="working"), nothing(chat))[1])
        with self.assertRaisesRegex(mode.Stop, "did not come to rest"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)
        chat = Chat()
        chat.later[1] = lambda chat: chat.set(readable=False)
        chat.later[4] = lambda chat: chat.set(readable=True)
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        chat = Chat()
        chat.later[1] = lambda chat: chat.set(readable=False)
        with self.assertRaisesRegex(mode.Stop, "The screen stayed unreadable"):
            self.apply(chat)
        for status in ("blocked", "error", "done"):
            chat = Chat()
            chat.later[2] = lambda chat, status=status: chat.set(status=status)
            with self.assertRaisesRegex(mode.Stop, f"The fresh chat reported {status} while the model was switched"):
                self.apply(chat)

    def test_the_verdict_waits_for_a_chat_that_keeps_changing(self):
        chat = Chat()
        chat.later[6] = lambda chat: chat.add("• Something else Codex wrote")
        began = self.clock.now
        result = self.apply(chat)
        self.assertEqual(result.outcome, "confirmed")
        self.assertIn("Something else", result.view[3])  # the view to continue from is the one that stayed
        self.assertGreaterEqual(self.clock.now - began, 5 * mode.POLL + mode.SETTLE)
        # Status lines beneath the prompt may redraw without restarting the wait.
        chat = Chat()
        steady = chat.view

        def redrawn():
            view = steady()
            return view[:3] + (view[3].replace("Context 0% used", f"Context {chat.looks}% used"),)
        chat.view = redrawn
        began = self.clock.now
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        self.assertLess(self.clock.now - began, mode.SETTLE + 1.0)


class Ledger(Case):
    """A retry of the switch calls apply() again with what the earlier attempt saved."""

    def typed(self, **more):
        return {"command": mode.COMMAND, "intent_at": 1.0, "sent_at": 2.0, "turn": 7, "sends": 1, **more}

    def test_confirmed_earlier_is_not_typed_again(self):
        chat = Chat(mode.CONFIRMATION)
        result = self.apply(chat, saved=self.typed(outcome="confirmed"))
        self.assertEqual((result.outcome, chat.sent, chat.looks), ("already", [], 0))
        self.assertTrue(any("not typed again" in line for line in chat.logged))

    def test_typed_earlier_without_an_outcome_is_settled_from_the_screen(self):
        # The attempt stopped between typing and the confirmation (Herdr did not answer a read).
        chat = Chat(mode.CONFIRMATION)
        self.assertEqual(self.apply(chat, saved=self.typed(outcome=None)).outcome, "already")
        self.assertEqual((chat.sent, chat.saved[-1]["outcome"]), ([], "confirmed"))
        chat = Chat()
        chat.later[3] = lambda chat: chat.add(mode.CONFIRMATION)
        self.assertEqual(self.apply(chat, saved=self.typed(outcome=None)).outcome, "confirmed")
        self.assertEqual(chat.sent, [])
        chat = Chat()
        with self.assertRaisesRegex(mode.Unconfirmed, "showed no confirmation"):
            self.apply(chat, saved=self.typed(outcome=None))
        self.assertEqual(chat.sent, [])  # it may have run or not: never typed twice on a guess

    def test_unconfirmed_earlier_stays_unconfirmed(self):
        chat = Chat()
        with self.assertRaisesRegex(mode.Unconfirmed, "an earlier attempt of this handoff"):
            self.apply(chat, saved=self.typed(outcome="unconfirmed", why="refused"))
        self.assertEqual((chat.sent, chat.looks), ([], 0))

    def test_a_read_error_passes_through_and_the_retry_types_nothing(self):
        chat = Chat()

        def fail(chat):
            raise subprocess.TimeoutExpired(["hc", "read"], 8)
        chat.later[2] = fail
        with self.assertRaises(subprocess.TimeoutExpired):
            self.apply(chat)
        saved = chat.saved[-1]
        self.assertEqual((saved["sends"], saved["outcome"]), (1, None))
        self.assertIn("sent_at", saved)
        result = self.apply(chat, saved=saved)  # the caller's retry, on the same chat
        self.assertEqual((result.outcome, len(chat.sent)), ("already", 1))

    def test_another_chat_than_the_confirmed_one_gets_the_command(self):
        chat = Chat()  # the confirmation this handoff saw is gone: not the chat that got the command
        result = self.apply(chat, saved=self.typed(outcome="confirmed"))
        self.assertEqual((result.outcome, len(chat.sent)), ("confirmed", 1))
        self.assertEqual((chat.saved[-1]["sends"], chat.saved[-1]["earlier_sends"]), (1, 1))

    def test_a_persons_later_selection_is_not_overridden(self):
        chat = Chat(mode.CONFIRMATION, OTHER)
        with self.assertRaisesRegex(mode.Stop, "Another model was selected in the fresh chat"):
            self.apply(chat, saved=self.typed(outcome="confirmed"))
        self.assertEqual(chat.sent, [])

    def test_a_saved_record_of_another_shape_is_ignored(self):
        for saved in ("confirmed", ["confirmed"], 7, {}):
            chat = Chat()
            self.assertEqual(self.apply(chat, saved=saved).outcome, "confirmed")
            self.assertEqual(len(chat.sent), 1)


if __name__ == "__main__":
    unittest.main()
