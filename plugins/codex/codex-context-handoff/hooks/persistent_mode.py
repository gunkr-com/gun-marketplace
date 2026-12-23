"""Keep Persistent mode across a context handoff.

Codex starts the chat after /clear with its configured defaults, so a chat that ran gpt-6.3-astra in Persistent
mode would continue on the default model and effort. When, and only when, the last turn of the original chat ran
that model in that mode, apply() types Codex's own `/model gpt-6.3-astra --reasoning=persistent` into the fresh,
empty chat before the continuation and waits for Codex to confirm it.

The command changes the open chat only (Codex 0.179.0 answers "... for this session only"); nothing here reads or
writes a configuration file, and no other model or effort is ever selected.

This module does not import the handoff hook: the hook passes in how to look at the terminal, how to judge the
fresh chat and how to type, so every guard of the switch (cancellation, the takeover guard, drafts, other input,
the old chat, the Goal) keeps deciding here too.
"""

import json
import os
import subprocess
import time
from collections import Counter, namedtuple

MODEL = "gpt-6.3-astra"
EFFORT = "persistent"
COMMAND = f"/model {MODEL} --reasoning={EFFORT}"
# The history line Codex adds once the chat runs the selection (measured with 0.179.0).
SELECTED = "• Model changed to "
CONFIRMATION = f"{SELECTED}{MODEL} {EFFORT} for this session only"
# Codex refuses the command with this while the fresh chat has no thread yet; only then is it typed once more.
STARTING = "try /model again in a moment"
ERROR_MARK = "■"  # how Codex starts an error line in the history
SEND_TIMEOUT = 20.0  # for the caller's Herdr send: it returns only after the command ran (about 5s measured)
CONFIRM_WAIT = 10.0  # how long Codex may take to show the confirmation after the command was typed
SETTLE = 2.0  # seconds the chat must stay at rest, unchanged, before the verdict counts
REDRAW_WAIT = 2.0  # seconds a problem may last (a passing frame, the typed command itself) before it is final
RETRY_PAUSE = 1.0
MAX_SENDS = 2  # the command itself, and once more only after Codex said the session was still starting
POLL = 0.2
TAIL = 1024 * 1024

Result = namedtuple("Result", "outcome view")
Result.__doc__ = """What apply() did, and the view of the fresh chat to continue from.

outcome: `not-needed` (the original chat's last turn did not run the model in Persistent mode; nothing was typed),
`confirmed`, or `already` (an earlier attempt of this handoff typed the command and the chat shows the
confirmation; nothing was typed again). There is no outcome for a chat left on another model: see Unconfirmed."""


class Stop(RuntimeError):
    """The fresh chat is no longer safe to type into; the message starts with the caller's own problem text."""


class Unconfirmed(Stop):
    """The command was typed but Codex refused it or never confirmed it. The chat is at rest with an empty prompt,
    on whatever model it had; the continuation must not follow as if the mode had been kept."""


def source_mode(transcript, tail=TAIL):
    """(model, effort) of the chat's last turn_context row, or None when it has none or it cannot be read.

    Only the turn itself counts: a selection made after the last turn never ran, so it is not carried over.
    """
    try:
        size = os.path.getsize(transcript)
    except (OSError, TypeError, ValueError):
        return None
    while True:
        start = max(0, size - tail)
        try:
            with open(transcript, "rb") as stream:
                stream.seek(start)
                lines = stream.read(size - start).split(b"\n")
        except OSError:
            return None
        for line in reversed(lines[1:] if start else lines):
            if b'"turn_context"' not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                return None  # the latest turn cannot be read: unknown, so nothing is switched
            if not isinstance(row, dict):
                return None  # not a row at all: the latest turn is unknown, never an earlier turn's mode
            if row.get("type") != "turn_context":
                continue  # another kind of row that names the type
            payload = row.get("payload")
            if not isinstance(payload, dict):
                return None
            model, effort = payload.get("model"), payload.get("effort")
            return (model, effort) if isinstance(model, str) and isinstance(effort, (str, type(None))) else None
        if not start:
            return None
        tail *= 4


def wanted(transcript):
    """Whether the original chat's last turn ran exactly the model in Persistent mode."""
    return source_mode(transcript) == (MODEL, EFFORT)


def prompt_index(lines):
    return next((index for index in range(len(lines) - 1, -1, -1) if lines[index].startswith("›")), None)


def history(screen):
    """The screen's lines above the composer's prompt, right-stripped."""
    lines = [line.rstrip() for line in screen.splitlines()]
    index = prompt_index(lines)
    return lines if index is None else lines[:index]


def identity(screen):
    """Every line down to the composer's prompt line: what only the chat changes (status lines may redraw)."""
    lines = [line.rstrip() for line in screen.rstrip().splitlines()]
    index = prompt_index(lines)
    return tuple(lines if index is None else lines[:index + 1])


def cells(lines):
    """History cells that start with a bullet or an error mark, each with the lines a narrow terminal wrapped."""
    cell = None
    for line in lines:
        if line.startswith(("•", ERROR_MARK)):
            if cell:
                yield cell
            cell = [line]
        elif cell and line.strip() and not line.startswith("›"):
            cell.append(line)
        else:
            if cell:
                yield cell
            cell = None
    if cell:
        yield cell


def squeezed(text):
    return "".join(text.split())


def selections(screen):
    """Codex's answers to model selections in the chat's history, oldest first, without whitespace."""
    found = (squeezed("".join(cell)) for cell in cells(history(screen)))
    return [text for text in found if text.startswith(squeezed(SELECTED))]


def confirmations(screen):
    return selections(screen).count(squeezed(CONFIRMATION))


def confirmed_on(screen):
    """Whether the latest model selection the chat's history shows is Codex's confirmation of the command, as a
    cell of its own (wrapped or not). A later selection of anything else ends it."""
    shown = selections(screen)
    return bool(shown) and shown[-1] == squeezed(CONFIRMATION)


def errors(screen):
    """Codex's error lines in the chat's history, oldest first, without whitespace."""
    found = (squeezed("".join(cell)) for cell in cells(history(screen)))
    return [text for text in found if text.startswith(ERROR_MARK)]


def refusal(screen, before):
    """`starting` or `refused` when the history gained an error line since `before` (the same words again count
    too), else None."""
    left = Counter(errors(before)) if before else Counter()
    verdict = None
    for text in errors(screen):
        if left[text]:
            left[text] -= 1  # it was there before the command
        elif squeezed(STARTING) in text:
            return "starting"
        else:
            verdict = "refused"
    return verdict


def own_echo(screen):
    """Whether the composer holds (the start of) the command itself: typed but not submitted yet."""
    lines = [line.rstrip() for line in screen.splitlines()]
    index = prompt_index(lines)
    text = lines[index][1:].strip() if index is not None else ""
    return bool(text) and COMMAND.startswith(text)


def at_rest(status, done_ok):
    return status == "idle" or (done_ok and status == "done")


def observe(before, look, check, done_ok, wait):
    """Watch the fresh chat after the command: (`confirmed` | `starting` | `refused` | `silent`, view) once the
    chat has stayed at rest with an empty prompt, unchanged, for SETTLE. Nothing is typed here.

    Only a confirmation the history gained since `before` counts: one that was already there says nothing about
    this command, which Codex may have refused.

    A problem (text in the composer, a busy or unreadable screen, anything check() reports) may pass within
    REDRAW_WAIT; one that stays is final, and so are another Herdr turn and a terminal that changed hands.
    """
    began = time.monotonic()
    deadline = began + wait
    limit = deadline + SETTLE + REDRAW_WAIT + wait  # the chat must come to rest at some point
    known = confirmations(before[3])
    trouble = steady = None  # since when a problem has lasted; (what the chat shows, since when)
    while True:
        view = look()
        now = time.monotonic()
        if view is None:
            raise Stop("The terminal no longer runs the original Codex in this worktree while the model was switched.")
        status, turn, _, screen = view
        if turn != before[1]:
            raise Stop(f"Herdr counted another turn while the model was switched ({before[1]} to {turn}).")
        if screen is None:
            problem = "The screen stayed unreadable"
        elif own_echo(screen):
            problem = "The model command was left unsubmitted in the composer"
        else:
            problem = check(view)
            if not problem and status != "working" and not at_rest(status, done_ok):
                problem = f"The fresh chat reported {status}"
        if problem:
            trouble, steady = trouble if trouble is not None else now, None
            if now - trouble >= REDRAW_WAIT:
                raise Stop(f"{problem} while the model was switched.")
        elif status == "working":
            trouble = steady = None  # Codex may still be applying the selection
        else:
            trouble = None
            shown = (status, identity(screen))
            if steady is None or steady[0] != shown:
                steady = (shown, now)
            settled = now - steady[1] >= SETTLE
            if confirmed_on(screen) and confirmations(screen) > known:
                if settled:
                    return "confirmed", view
            elif settled:
                refused = refusal(screen, before[3])
                if refused or now >= deadline:
                    return refused or "silent", view
        if now >= limit:
            raise Stop("The fresh chat did not come to rest after the model command.")
        time.sleep(POLL)


WHY = {
    "refused": "Codex answered the command with an error",
    "starting": "Codex kept answering that the session was still starting",
    "silent": f"Codex showed no confirmation within {CONFIRM_WAIT:g}s",
}


def unconfirmed(why, what):
    return (f"The fresh chat could not be switched to {MODEL} in Persistent mode ({WHY.get(why, WHY['silent'])}, "
            f"after {what}); it was not typed again and the continuation was not sent. The chat is empty and on "
            "its own model.")


def apply(transcript, view, *, look, check, send, saved=None, save=None, log=print, done_ok=False):
    """Switch the fresh chat to the model in Persistent mode when the original chat's last turn ran in it.

    `view`: (status, Herdr turn, status time, screen) of the fresh chat, already verified by the caller as at rest
    with an empty prompt. `look()` returns such a view (None once the terminal changed hands). `check(view)`
    returns why the switch must stop, or None. `send(text, guard)` types `text` and submits it, with `guard`
    (`("--if", "idle")` or nothing) passed on to Herdr, and returns Herdr's answer. `saved` and `save(entry)` keep
    this step's record in the handoff's ledger, so that a retry of the switch never types the command again
    without proof that it is needed. `done_ok`: the chat may report `done` instead of idle (after a held message).

    Returns a Result; raises Stop when the chat is not safe to type into, with the reason the caller gave first,
    and Unconfirmed when the command was typed without Codex confirming it: the handoff never continues on another
    model as if nothing happened. Errors of look() pass through for the caller's own retry rules; an error of
    send() is settled from the screen.
    """
    if not wanted(transcript):
        return Result("not-needed", view)
    entry = dict(saved) if isinstance(saved, dict) else {}

    def record(**fields):
        entry.update(fields)
        if save:
            save(dict(entry))

    if view is None or view[3] is None or not at_rest(view[0], done_ok):
        raise Stop("The fresh chat was not at rest just before the model command.")
    problem = check(view)
    if problem:
        raise Stop(f"{problem} just before the model command.")
    typed = bool(entry.get("intent_at"))
    if typed and confirmed_on(view[3]):
        record(outcome="confirmed")
        log("model switch: already confirmed in this chat; not typed again")
        return Result("already", view)
    if typed and entry.get("outcome") == "unconfirmed":
        raise Unconfirmed(unconfirmed(entry.get("why"), "an earlier attempt of this handoff"))
    if typed and entry.get("outcome") == "confirmed":
        if selections(view[3]):
            # Someone chose a model in this chat after the handoff's own selection: theirs stands.
            raise Stop("Another model was selected in the fresh chat after the handoff's own selection.")
        # The confirmation was on this terminal and is gone: another chat than the one that got the command.
        log("model switch: the confirmed chat is no longer on screen; this chat needs the command")
        entry, typed = {"earlier_sends": entry.get("sends", 0) + entry.get("earlier_sends", 0)}, False
    sends = entry.get("sends", 0)
    while True:
        if typed:
            # Typed by an earlier attempt that never saw the outcome: only the screen can tell now.
            log("model switch: the command was typed earlier; waiting for its confirmation without typing")
            typed = False
        else:
            sends += 1
            record(command=COMMAND, intent_at=time.time(), turn=view[1], sends=sends, outcome=None)
            try:
                sent = send(COMMAND, ("--if", "idle") if view[0] == "idle" else ())
            except (subprocess.SubprocessError, ValueError, OSError) as error:
                sent = {"error": type(error).__name__, "code": getattr(error, "returncode", None)}
            record(sent_at=time.time(), result=sent)
            log(f"model command sent: {json.dumps(sent)}")
            if isinstance(sent, dict) and sent.get("started"):
                raise Stop("The model command started a turn in the fresh chat (it was submitted as a prompt).")
        verdict, view = observe(view, look, check, done_ok, CONFIRM_WAIT)
        if verdict == "confirmed":
            record(outcome="confirmed")
            log(f"model switch: Codex confirmed {MODEL} {EFFORT} for this chat only")
            return Result("confirmed", view)
        if verdict != "starting" or sends >= MAX_SENDS:
            record(outcome="unconfirmed", why=verdict)
            log(f"model switch: not confirmed ({verdict}); the continuation is not sent")
            raise Unconfirmed(unconfirmed(verdict, "the command"))
        log("model switch: Codex said the session was still starting; typing the command once more")
        time.sleep(RETRY_PAUSE)
        view = look()
        if view is None or view[3] is None or not at_rest(view[0], done_ok):
            raise Stop("The fresh chat was not at rest just before the model command was typed again.")
        problem = check(view)
        if problem:
            raise Stop(f"{problem} just before the model command was typed again.")
