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
UNREADABLE = "No fresh, empty prompt after /clear (unreadable)"
NO_FOOTER = "No fresh, empty prompt after /clear (no prompt in the footer)"
ZERO = {"confirmations": 0, "starting": 0, "errors": 0}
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
        self.footer = STATUS
        self.readable = self.there = True
        self.cancelled = self.footer_problem = False
        self.on_send = [on_send] if callable(on_send) else list(on_send)
        self.sent, self.saved, self.logged, self.later = [], [], [], {}
        self.looks = self.checks = 0

    def add(self, cell):
        self.cells.append(cell)

    def set(self, **fields):
        for name, value in fields.items():
            setattr(self, name, value)

    def view(self):
        shown = screen(*self.cells, prompt=self.prompt, status=self.footer) if self.readable else None
        return self.status, self.turn, 1234, shown

    def look(self):
        self.looks += 1
        change = self.later.pop(self.looks, None)
        if change:
            change(self)
        return self.view() if self.there else None

    def check(self, view):
        """The caller's judgment of the fresh chat, reduced to what these tests script. As in the hook, what is
        not about the screen comes first, and a Herdr message in the composer is left to its prompt hook."""
        self.checks += 1
        if self.cancelled:
            return CANCELLED
        if view[3] is None:
            return UNREADABLE
        prompts = [line.rstrip() for line in view[3].splitlines() if line.startswith("›")]
        if not prompts or (self.footer_problem and view[3] == self.view()[3]):
            return NO_FOOTER
        return None if prompts[-1] == PLACEHOLDER or prompts[-1].startswith("› <hc") else TEXT_APPEARED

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
        self.assertEqual(mode.counts(shown), {"confirmations": 1, "starting": 0, "errors": 0})
        self.assertEqual(mode.identity(shown)[-1], PLACEHOLDER)
        self.assertTrue(mode.empty_prompt(shown))
        self.assertFalse(mode.own_echo(shown))
        self.assertFalse(mode.confirmed_on(screen()))
        self.assertEqual(mode.PLACEHOLDER, PLACEHOLDER)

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

    def test_only_what_the_history_gained_answers_the_command(self):
        self.assertEqual(mode.counts(screen(UNAVAILABLE, STARTING, mode.CONFIRMATION, STARTING, OTHER)),
                         {"confirmations": 1, "starting": 2, "errors": 1})
        self.assertEqual(mode.answer(screen(mode.CONFIRMATION), ZERO), "confirmed")
        was = mode.counts(screen(mode.CONFIRMATION))
        self.assertIsNone(mode.answer(screen(mode.CONFIRMATION), was))  # there before the command
        self.assertEqual(mode.answer(screen(mode.CONFIRMATION, UNAVAILABLE), was), "refused")
        self.assertEqual(mode.answer(screen(mode.CONFIRMATION, mode.CONFIRMATION), was), "confirmed")
        self.assertIsNone(mode.answer(screen(mode.CONFIRMATION, mode.CONFIRMATION, OTHER), was))
        self.assertIsNone(mode.answer(screen(STARTING), mode.counts(screen(STARTING))))
        self.assertEqual(mode.answer(screen(STARTING, STARTING), mode.counts(screen(STARTING))), "starting")  # the same words again
        self.assertEqual(mode.answer(screen(STARTING, UNAVAILABLE), ZERO), "refused")  # no reason to type again
        self.assertIsNone(mode.answer(screen("• Something else"), ZERO))

    def test_a_saved_count_is_only_trusted_as_one(self):
        self.assertEqual(mode.baseline(dict(ZERO, more=1)), ZERO)
        for saved in (None, [], "0", {"confirmations": 0, "starting": 0}, dict(ZERO, errors=-1), dict(ZERO, errors="0"),
                      dict(ZERO, starting=True), dict(ZERO, confirmations=0.0)):
            self.assertIsNone(mode.baseline(saved))

    def test_only_the_whole_command_is_its_own_echo(self):
        self.assertTrue(mode.own_echo(screen(prompt=f"› {mode.COMMAND}")))
        self.assertTrue(mode.own_echo(screen(prompt="› /model gpt-6.3-astra\n  --reasoning=persistent")))  # wrapped
        for typed in ("/", "/m", "/model", mode.COMMAND[:30], mode.COMMAND + " and more", "wait " + mode.COMMAND,
                      "hello", "/model gpt-6.2-sol", "/clear", "/model\n  gpt-6.2-sol", mode.COMMAND + "\n  one more line"):
            with self.subTest(typed=typed):
                self.assertFalse(mode.own_echo(screen(prompt=f"› {typed}")))
        self.assertFalse(mode.own_echo(screen()))

    def test_the_composer_is_in_the_footer(self):
        # A prompt line of the history (a held message, an earlier prompt) far above the footer is not the composer.
        above = screen("› " + mode.COMMAND).replace(PLACEHOLDER, "\n" * 12 + "  a dialog without a prompt")
        self.assertFalse(mode.own_echo(above))
        self.assertFalse(mode.empty_prompt(above))
        self.assertEqual(mode.identity(above), tuple(mode.rows(above)))
        held = screen("› <hc from=\"t9 worker\">done</hc>", mode.CONFIRMATION)
        self.assertTrue(mode.empty_prompt(held))
        self.assertTrue(mode.confirmed_on(held))
        self.assertFalse(mode.empty_prompt(screen(prompt="›")))  # a bare prompt may hide a draft
        self.assertFalse(mode.empty_prompt(screen(prompt=PLACEHOLDER + " x")))

    def test_what_may_redraw_beneath_the_empty_prompt(self):
        good = screen(mode.CONFIRMATION)
        self.assertTrue(mode.redrawn(screen(mode.CONFIRMATION, status="  weekly 44% left\n\n  Context 1% used\n  more"), good))
        for cells, prompt, status in (
            ((mode.CONFIRMATION, "• more"), PLACEHOLDER, STATUS),  # the chat changed
            ((), PLACEHOLDER, STATUS),
            ((mode.CONFIRMATION,), "› x", STATUS),
            ((mode.CONFIRMATION,), "›", STATUS),
            ((mode.CONFIRMATION,), PLACEHOLDER, "  ╭ Allow this?\n  │ yes"),
            ((mode.CONFIRMATION,), PLACEHOLDER, "  press esc to cancel"),
            ((mode.CONFIRMATION,), PLACEHOLDER, "• a line of the chat"),
            ((mode.CONFIRMATION,), PLACEHOLDER, "\n".join(["  status"] * 9)),  # the prompt left the footer
        ):
            with self.subTest(cells=cells, prompt=prompt, status=status):
                self.assertFalse(mode.redrawn(screen(*cells, prompt=prompt, status=status), good))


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
        # The record of the intent, with what the history showed then, is saved before anything is typed.
        self.assertEqual((chat.saved[0]["sends"], chat.saved[0]["before"]), (1, ZERO))
        self.assertNotIn("sent_at", chat.saved[0])
        self.assertIsNone(chat.saved[0]["outcome"])
        # Counts and Herdr's answer, never a line of the screen.
        self.assertNotIn("Model changed", json.dumps(chat.saved))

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

    def test_never_typed_over_a_message_in_the_composer(self):
        # The caller's check leaves a Herdr message being pasted to its prompt hook; the prompt is not empty all the same.
        chat = Chat()
        chat.set(prompt="› <hc from=\"t9 worker\">done</hc>")
        with self.assertRaisesRegex(mode.Stop, "prompt was not empty just before the model command"):
            self.apply(chat)
        self.assertEqual((chat.sent, chat.saved), ([], []))
        # Arriving after the confirmation, it keeps the chat from counting as at rest: no verdict while it is there.
        chat = Chat()
        chat.later[3] = lambda chat: chat.set(prompt="› <hc from=\"t9 worker\">done</hc>")
        with self.assertRaisesRegex(mode.Stop, "did not come to rest"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)
        chat = Chat()
        chat.later[3] = lambda chat: chat.set(prompt="› <hc from=\"t9 worker\">done</hc>")
        chat.later[9] = lambda chat: chat.set(prompt=PLACEHOLDER)  # its hook took it
        began = self.clock.now
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        self.assertGreaterEqual(self.clock.now - began, 8 * mode.POLL + mode.SETTLE)

    def test_text_in_the_composer_stops_at_once_even_when_it_goes_again(self):
        for typed in ("› x", "› /", "› /m", "› /model", "› /model\n  gpt-6.2-sol", f"› {mode.COMMAND} now"):
            with self.subTest(typed=typed):
                chat = Chat()
                chat.later[4] = lambda chat, typed=typed: chat.set(prompt=typed)
                chat.later[5] = lambda chat: chat.set(prompt=PLACEHOLDER)  # erased before the next look
                with self.assertRaises(mode.Stop) as stopped:
                    self.apply(chat)
                self.assertTrue(str(stopped.exception).startswith(TEXT_APPEARED))  # the caller traces such text by this
                self.assertNotIsInstance(stopped.exception, mode.Unconfirmed)
                self.assertEqual((len(chat.sent), chat.looks), (1, 4))  # the look that saw it was the last

    def test_what_is_final_is_final_at_once(self):
        for change in ({"cancelled": True}, {"cancelled": True, "readable": False},
                       {"cancelled": True, "prompt": f"› {mode.COMMAND}"}, {"cancelled": True, "footer": "  redrawn"}):
            with self.subTest(change=change):
                chat = Chat(on_send=nothing)
                chat.later[3] = lambda chat, change=change: chat.set(**change)
                with self.assertRaises(mode.Stop) as stopped:
                    self.apply(chat)
                self.assertTrue(str(stopped.exception).startswith("Handoff was cancelled"))
                self.assertNotIsInstance(stopped.exception, mode.Unconfirmed)
                self.assertEqual((len(chat.sent), chat.looks), (1, 3))
        for status in ("blocked", "error", "done"):
            chat = Chat()
            chat.later[2] = lambda chat, status=status: chat.set(status=status)
            with self.assertRaisesRegex(mode.Stop, f"The fresh chat reported {status} while the model was switched"):
                self.apply(chat)
            self.assertEqual(chat.looks, 2)

    def test_the_whole_command_may_show_until_codex_runs_it(self):
        def typed(chat):
            chat.set(prompt=f"› {mode.COMMAND}")
            return nothing(chat)
        chat = Chat(on_send=typed)
        chat.later[4] = lambda chat: (chat.set(prompt=PLACEHOLDER), chat.add(mode.CONFIRMATION))
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        # Left there, it was never submitted: stop, and never type over it.
        chat = Chat(on_send=typed)
        began = self.clock.now
        with self.assertRaisesRegex(mode.Stop, "left unsubmitted in the composer"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)
        self.assertLess(self.clock.now - began, mode.REDRAW_WAIT + 2 * mode.POLL)

    def test_a_frame_that_says_nothing_is_waited_out_briefly(self):
        chat = Chat()
        chat.later[1] = lambda chat: chat.set(readable=False)  # Herdr reported the read incomplete
        chat.later[4] = lambda chat: chat.set(readable=True)
        began = self.clock.now
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        self.assertGreaterEqual(self.clock.now - began, 3 * mode.POLL + mode.SETTLE)  # at rest counted from after it
        chat = Chat()
        chat.later[1] = lambda chat: chat.set(readable=False)
        began = self.clock.now
        with self.assertRaisesRegex(mode.Stop, "unreadable"):
            self.apply(chat)
        self.assertLess(self.clock.now - began, mode.REDRAW_WAIT + 2 * mode.POLL)
        # Status lines redrawn beneath the unchanged empty prompt, which the caller's check reads as no footer.
        chat = Chat()
        chat.later[3] = lambda chat: chat.set(footer="  weekly 44% left\n\n  Context 0% used\n  more", footer_problem=True)
        chat.later[6] = lambda chat: chat.set(footer=STATUS, footer_problem=False)
        self.assertEqual(self.apply(chat).outcome, "confirmed")
        # A dialog beneath it, or the chat itself changing in such a frame, is not a redraw.
        for change in ({"footer": "  ╭ Allow this?\n  │ yes"}, {"cells": ["• something new"]}):
            chat = Chat()
            chat.later[3] = lambda chat, change=change: chat.set(footer_problem=True, **change)
            with self.assertRaises(mode.Stop) as stopped:
                self.apply(chat)
            self.assertTrue(str(stopped.exception).startswith(NO_FOOTER))
            self.assertEqual(chat.looks, 3)

    def test_such_frames_are_waited_out_only_so_often(self):
        chat = Chat(on_send=nothing)
        for look in (2, 6, 10):
            chat.later[look] = lambda chat: chat.set(readable=False)
            chat.later[look + 1] = lambda chat: chat.set(readable=True)
        with self.assertRaisesRegex(mode.Stop, "unreadable"):
            self.apply(chat)
        self.assertEqual((chat.looks, mode.MAX_REDRAWS), (10, 2))  # the third one is final

    def test_a_turn_means_it_was_taken_as_a_prompt(self):
        chat = Chat(on_send=lambda chat: {"started": True, "status": "working", "turn": chat.turn})
        with self.assertRaisesRegex(mode.Stop, "started a turn"):
            self.apply(chat)
        self.assertEqual((len(chat.sent), chat.looks), (1, 0))
        chat = Chat()
        chat.later[3] = lambda chat: chat.set(turn=8)
        with self.assertRaisesRegex(mode.Moved, r"Herdr counted another turn while the model was switched \(7 to 8\)"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)
        self.assertTrue(issubclass(mode.Moved, mode.Stop) and not issubclass(mode.Moved, mode.Unconfirmed))

    def test_the_terminal_changed_hands(self):
        chat = Chat()
        chat.later[2] = lambda chat: chat.set(there=False)
        with self.assertRaisesRegex(mode.Stop, "no longer runs the original Codex"):
            self.apply(chat)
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
        chat = Chat(mode.CONFIRMATION)
        before = chat.view()
        chat.later[2] = lambda chat: chat.add(UNAVAILABLE)
        verdict, view = mode.observe(before, chat.look, chat.check, False, mode.CONFIRM_WAIT, mode.counts(before[3]))
        self.assertEqual(verdict, "refused")
        self.assertIn("unavailable", view[3])
        chat = Chat(mode.CONFIRMATION)
        before = chat.view()
        self.assertEqual(mode.observe(before, chat.look, chat.check, False, mode.CONFIRM_WAIT, mode.counts(before[3]))[0], "silent")
        chat.later[chat.looks + 2] = lambda chat: chat.add(mode.CONFIRMATION)
        self.assertEqual(mode.observe(before, chat.look, chat.check, False, mode.CONFIRM_WAIT, mode.counts(before[3]))[0], "confirmed")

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
        self.assertEqual(chat.saved[-1]["before"], dict(ZERO, starting=1))  # counted anew before the second one
        chat = Chat(on_send=answers(STARTING))
        with self.assertRaisesRegex(mode.Unconfirmed, "kept answering that the session was still starting"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), mode.MAX_SENDS)
        self.assertEqual(mode.MAX_SENDS, 2)

    def test_nothing_is_waited_out_just_before_typing_again(self):
        for change, words, kind in (({"prompt": "› typing now"}, TEXT_APPEARED, mode.Stop),
                                    ({"readable": False}, "The fresh chat was not at rest", mode.Stop),
                                    ({"status": "working"}, "The fresh chat was not at rest", mode.Stop),
                                    ({"turn": 8}, "Herdr counted another turn just before", mode.Moved),
                                    ({"there": False}, "The terminal no longer runs", mode.Stop)):
            with self.subTest(change=change):
                chat = Chat(on_send=answers(STARTING))
                chat.later[13] = lambda chat, change=change: chat.set(**change)  # in the pause after the refusal
                chat.later[14] = lambda chat: chat.set(prompt=PLACEHOLDER, readable=True, status="idle")
                with self.assertRaises(kind) as stopped:
                    self.apply(chat)
                self.assertTrue(str(stopped.exception).startswith(words), str(stopped.exception))
                self.assertIn("typed again", str(stopped.exception))
                self.assertEqual((len(chat.sent), chat.looks), (1, 13))

    def test_an_error_line_from_before_the_command_is_not_its_answer(self):
        # The fresh chat may open with an error of its own (a tool server that did not start, say).
        startup = "■ MCP client for `docs` failed to start"
        self.assertIsNone(mode.answer(screen(startup), mode.counts(screen(startup))))
        chat = Chat(startup)
        result = self.apply(chat)
        self.assertEqual((result.outcome, len(chat.sent), chat.saved[0]["before"]), ("confirmed", 1, dict(ZERO, errors=1)))
        chat = Chat(startup, on_send=nothing)
        with self.assertRaisesRegex(mode.Unconfirmed, "showed no confirmation"):  # silence, not a refusal
            self.apply(chat)

    def test_any_other_refusal_is_not_typed_again(self):
        chat = Chat(on_send=[answers(UNAVAILABLE), confirm])
        with self.assertRaises(mode.Unconfirmed):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)

    def test_a_busy_chat(self):
        def busy(chat):
            chat.set(status="working")
            chat.later[chat.looks + 6] = lambda chat: (chat.set(status="idle"), chat.add(mode.CONFIRMATION))
            return nothing(chat)
        self.assertEqual(self.apply(Chat(on_send=busy)).outcome, "confirmed")
        chat = Chat(on_send=lambda chat: (chat.set(status="working"), nothing(chat))[1])
        with self.assertRaisesRegex(mode.Stop, "did not come to rest"):
            self.apply(chat)
        self.assertEqual(len(chat.sent), 1)
        # What the caller's check says about a busy chat comes first.
        chat = Chat(on_send=lambda chat: (chat.set(status="working", cancelled=True), nothing(chat))[1])
        with self.assertRaisesRegex(mode.Stop, "Handoff was cancelled"):
            self.apply(chat)
        self.assertEqual(chat.looks, 1)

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
        return {"command": mode.COMMAND, "intent_at": 1.0, "sent_at": 2.0, "turn": 7, "sends": 1, "before": dict(ZERO), **more}

    def test_confirmed_earlier_is_not_typed_again(self):
        chat = Chat(mode.CONFIRMATION)
        result = self.apply(chat, saved=self.typed(outcome="confirmed"))
        self.assertEqual((result.outcome, chat.sent, chat.looks), ("already", [], 0))
        self.assertTrue(any("nothing typed" in line for line in chat.logged))

    def test_a_chat_already_on_the_selection_needs_no_command(self):
        chat = Chat(OTHER, mode.CONFIRMATION)  # no record of it in this handoff; Codex's own word all the same
        result = self.apply(chat)
        self.assertEqual((result.outcome, chat.sent, chat.looks), ("already", [], 0))
        self.assertEqual(chat.saved, [{"outcome": "confirmed"}])

    def test_someones_selection_is_never_replaced(self):
        for cells, saved in (((OTHER,), None), ((mode.CONFIRMATION, OTHER), None),
                             ((mode.CONFIRMATION, OTHER), self.typed(outcome="confirmed")),
                             ((OTHER,), self.typed(outcome=None)), ((OTHER,), self.typed(outcome="unconfirmed", why="silent"))):
            with self.subTest(cells=cells, saved=saved):
                chat = Chat(*cells)
                with self.assertRaisesRegex(mode.Stop, "Another model was selected in the fresh chat") as stopped:
                    self.apply(chat, saved=saved)
                self.assertNotIsInstance(stopped.exception, mode.Unconfirmed)
                self.assertEqual((chat.sent, chat.looks), ([], 0))

    def test_a_confirmation_that_is_gone_is_not_typed_again(self):
        # A manual /clear or /new, or a small screen that scrolled: the same to look at, so nothing is typed.
        for saved in (self.typed(outcome="confirmed"), {"outcome": "confirmed"}):
            chat = Chat()
            with self.assertRaisesRegex(mode.Stop, "no longer on the screen") as stopped:
                self.apply(chat, saved=saved)
            self.assertNotIsInstance(stopped.exception, mode.Unconfirmed)
            self.assertEqual((chat.sent, chat.looks, chat.saved), ([], 0, []))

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

    def test_an_answer_that_came_while_no_one_looked(self):
        # Codex refused the earlier command as still starting; the attempt never saw it. The counts from before
        # that command prove it, so it is typed once more, as it would have been.
        chat = Chat(STARTING)
        result = self.apply(chat, saved=self.typed(outcome=None))
        self.assertEqual((result.outcome, len(chat.sent), chat.saved[-1]["sends"]), ("confirmed", 1, 2))
        chat = Chat(STARTING, STARTING)  # both commands were refused so
        with self.assertRaisesRegex(mode.Unconfirmed, "kept answering that the session was still starting"):
            self.apply(chat, saved=self.typed(outcome=None, sends=2, before=dict(ZERO, starting=1)))
        self.assertEqual(chat.sent, [])
        chat = Chat(UNAVAILABLE)
        began = self.clock.now
        with self.assertRaisesRegex(mode.Unconfirmed, "answered the command with an error"):
            self.apply(chat, saved=self.typed(outcome=None))
        self.assertEqual(chat.sent, [])
        self.assertLess(self.clock.now - began, mode.CONFIRM_WAIT)
        # Without those counts the line may be older than the command: nothing is typed on it.
        for before in (None, "0", {"starting": 0}):
            chat = Chat(STARTING)
            saved = self.typed(outcome=None)
            saved["before"] = before
            with self.assertRaisesRegex(mode.Unconfirmed, "showed no confirmation"):
                self.apply(chat, saved=saved)
            self.assertEqual(chat.sent, [])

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
        self.assertEqual((saved["sends"], saved["outcome"], saved["before"]), (1, None, ZERO))
        self.assertIn("sent_at", saved)
        result = self.apply(chat, saved=saved)  # the caller's retry, on the same chat
        self.assertEqual((result.outcome, len(chat.sent)), ("already", 1))

    def test_a_saved_record_of_another_shape_is_ignored(self):
        for saved in ("confirmed", ["confirmed"], 7, {}):
            chat = Chat()
            self.assertEqual(self.apply(chat, saved=saved).outcome, "confirmed")
            self.assertEqual(len(chat.sent), 1)


if __name__ == "__main__":
    unittest.main()
