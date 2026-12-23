"""Keep Persistent mode across a context handoff.

Codex starts the chat after /clear with its configured defaults, so a chat that ran gpt-6.3-astra in Persistent
mode would continue on the default model and effort. When, and only when, the last turn of the original chat ran
that model in that mode, apply() types Codex's own `/model gpt-6.3-astra --reasoning=persistent` into the fresh,
empty chat before the continuation and waits for Codex to confirm it.

The command changes the open chat only (Codex 0.179.0 answers "... for this session only"); nothing here reads or
writes a configuration file, and no other model or effort is ever selected.

This module does not import the handoff hook: the hook passes in how to look at the terminal, how to judge the
fresh chat and how to type, so every guard of the switch (cancellation, the takeover guard, drafts, other input,
the old chat, the Goal) keeps deciding here too, on every look and before anything else.

A model someone selected in the fresh chat is never replaced, and a selection this handoff saw confirmed is never
typed a second time.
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
PLACEHOLDER = "› Ask Codex to do anything"  # what Codex shows at an empty prompt, and only there
FOOTER = 8  # the composer's prompt sits within this many lines of the screen's end (status lines may wrap)
DIALOG = ("›", "•", "╭", "│", "╰", "┌", "└")  # how a line of a dialog or of the chat starts, never a status line
SELECTED = "• Model changed to "
CONFIRMATION = f"{SELECTED}{MODEL} {EFFORT} for this session only"
# Codex refuses the command with this while the fresh chat has no thread yet; only then is it typed once more.
STARTING = "try /model again in a moment"
ERROR_MARK = "■"  # how Codex starts an error line in the history
SEND_TIMEOUT = 20.0  # for the caller's Herdr send: it returns only after the command ran (about 5s measured)
CONFIRM_WAIT = 10.0  # how long Codex may take to show the confirmation after the command was typed
SETTLE = 2.0  # seconds the chat must stay at rest, unchanged, before the verdict counts
REDRAW_WAIT = 2.0  # seconds a frame that says nothing (see observe) may last before it is final
MAX_REDRAWS = 2  # such frames waited out per look at the command's outcome; the next one is final
RETRY_PAUSE = 1.0
MAX_SENDS = 2  # the command itself, and once more only after Codex said the session was still starting
POLL = 0.2
TAIL = 1024 * 1024

Result = namedtuple("Result", "outcome view")
Result.__doc__ = """What apply() did, and the view of the fresh chat to continue from.

outcome: `not-needed` (the original chat's last turn did not run the model in Persistent mode; nothing was typed),
`confirmed`, or `already` (the chat's latest model selection already is the confirmation, from an earlier attempt
of this handoff or not; nothing was typed). There is no outcome for a chat left on another model: see
Unconfirmed."""


class Stop(RuntimeError):
    """The fresh chat is no longer safe to type into; the message starts with the caller's own problem text."""


class Moved(Stop):
    """Herdr counted another turn in the fresh chat while the model was switched."""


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
    """The index of the composer's prompt line: the last `›` line of the footer, None when it has none."""
    first = max(len(lines) - 1 - FOOTER, 0)
    return next((index for index in range(len(lines) - 1, first - 1, -1) if lines[index].startswith("›")), None)


def rows(screen):
    return [line.rstrip() for line in screen.rstrip().splitlines()]


def history(screen):
    """The screen's lines above the composer's prompt (all of them when the footer has no prompt)."""
    lines = rows(screen)
    index = prompt_index(lines)
    return lines if index is None else lines[:index]


def identity(screen):
    """Every line down to the composer's prompt line: what only the chat changes (status lines may redraw)."""
    lines = rows(screen)
    index = prompt_index(lines)
    return tuple(lines if index is None else lines[:index + 1])


def empty_prompt(screen):
    """Whether the composer shows exactly the placeholder: empty, with no draft and no message being pasted."""
    lines = rows(screen)
    index = prompt_index(lines)
    return index is not None and lines[index] == PLACEHOLDER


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


def confirmed_on(screen):
    """Whether the latest model selection the chat's history shows is Codex's confirmation of the command, as a
    cell of its own (wrapped or not). A later selection of anything else ends it."""
    shown = selections(screen)
    return bool(shown) and shown[-1] == squeezed(CONFIRMATION)


def counts(screen):
    """How many answers of each kind the chat's history shows: the confirmation, Codex's "still starting" and its
    other error lines. Counted, not kept: the same words may come again, and no text of the screen is saved."""
    errors = [text for text in (squeezed("".join(cell)) for cell in cells(history(screen))) if text.startswith(ERROR_MARK)]
    starting = sum(squeezed(STARTING) in text for text in errors)
    return {"confirmations": selections(screen).count(squeezed(CONFIRMATION)), "starting": starting,
            "errors": len(errors) - starting}


def baseline(saved):
    """A saved counts() record, or None when it is not one."""
    keys = ("confirmations", "starting", "errors")
    if isinstance(saved, dict) and all(type(saved.get(key)) is int and saved[key] >= 0 for key in keys):
        return {key: saved[key] for key in keys}
    return None


def answer(screen, base):
    """What the history gained since the counts `base`: `confirmed`, `refused`, `starting` or None. A confirmation
    that was already there says nothing about a later command, and neither does an old error."""
    now = counts(screen)
    if confirmed_on(screen) and now["confirmations"] > base["confirmations"]:
        return "confirmed"
    if now["errors"] > base["errors"]:
        return "refused"
    return "starting" if now["starting"] > base["starting"] else None


def own_echo(screen):
    """Whether the composer holds exactly the whole command (as pasted, wrapped or not) and nothing else: typed
    but not submitted yet. A part of it, or more than it, is someone's text."""
    lines = rows(screen)
    index = prompt_index(lines)
    if index is None:
        return False
    typed = [lines[index][1:]]
    for line in lines[index + 1:]:
        if not line.strip():
            break
        typed.append(line)
    return squeezed("".join(typed)) == squeezed(COMMAND)


def redrawn(screen, good):
    """Whether `screen` differs from the last good frame only beneath the empty prompt, by lines that can be status
    lines: the placeholder in place, every line above it unchanged, no dialog and no line of the chat beneath."""
    lines = rows(screen)
    index = prompt_index(lines)
    if index is None or lines[index] != PLACEHOLDER or identity(screen) != identity(good):
        return False
    return not any(line.strip().startswith(DIALOG) or "esc to " in line for line in lines[index + 1:])


def at_rest(status, done_ok):
    return status == "idle" or (done_ok and status == "done")


def ready(view, check, done_ok, when):
    """Stop unless the chat can take the command now: at rest, nothing the caller objects to, an empty prompt."""
    if view is None:
        raise Stop(f"The terminal no longer runs the original Codex in this worktree {when}.")
    if view[3] is None or not at_rest(view[0], done_ok):
        raise Stop(f"The fresh chat was not at rest {when}.")
    problem = check(view)
    if problem:
        raise Stop(f"{problem} {when}.")
    if not empty_prompt(view[3]):
        raise Stop(f"The fresh chat's prompt was not empty {when}.")


def observe(before, look, check, done_ok, wait, base):
    """Watch the fresh chat after the command: (`confirmed` | `starting` | `refused` | `silent`, view) once the
    chat has stayed at rest with an empty prompt, unchanged, for SETTLE. Nothing is typed here.

    check() speaks first on every look, and what it reports is final at once: text in the composer even for a
    moment, a cancellation, a missing guard, a changed Goal, other content. Only a frame that says nothing may
    pass, for REDRAW_WAIT and MAX_REDRAWS times at most: a read Herdr reports incomplete, status lines redrawn
    beneath the unchanged empty prompt, or the whole command still in the composer. Whether a problem is about the
    frame alone is asked of check() itself, with the last good screen in the frame's place. Another Herdr turn and
    a terminal that changed hands are final too.

    `base`: counts() of the screen before the command was typed; only what the history gained since counts.
    """
    deadline = time.monotonic() + wait
    limit = deadline + wait + SETTLE  # the chat must come to rest at some point
    good = before[3]
    trouble = steady = None  # since when a frame that says nothing has lasted; (what the chat shows, since when)
    frames = 0
    while True:
        view = look()
        now = time.monotonic()
        if view is None:
            raise Stop("The terminal no longer runs the original Codex in this worktree while the model was switched.")
        status, turn, since, screen = view
        if turn != before[1]:
            raise Moved(f"Herdr counted another turn while the model was switched ({before[1]} to {turn}).")
        problem = check(view) or (screen is None and "The screen stayed unreadable") or None
        if problem:
            echo = screen is not None and own_echo(screen)
            passing = screen is None or echo or redrawn(screen, good)
            if not passing or check((status, turn, since, good)):
                raise Stop(f"{problem} while the model was switched.")
            if trouble is None:
                trouble, frames = now, frames + 1
            steady = None
            if frames > MAX_REDRAWS or now - trouble >= REDRAW_WAIT:
                problem = "The model command was left unsubmitted in the composer" if echo else problem
                raise Stop(f"{problem} while the model was switched.")
        elif status != "working" and not at_rest(status, done_ok):
            raise Stop(f"The fresh chat reported {status} while the model was switched.")
        elif status == "working" or not empty_prompt(screen):
            # Not at rest yet: Codex may still be applying the selection, or a prompt hook deciding on a message.
            trouble = steady = None
        else:
            trouble, good = None, screen
            shown = (status, identity(screen))
            if steady is None or steady[0] != shown:
                steady = (shown, now)
            if now - steady[1] >= SETTLE:
                verdict = answer(screen, base)
                if verdict or now >= deadline:
                    return verdict or "silent", view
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
    without proof that Codex refused it. `done_ok`: the chat may report `done` instead of idle (after a held
    message).

    Returns a Result. Raises Stop when the chat is not safe to type into (with the reason the caller gave first),
    when someone selected another model there, or when the selection this handoff saw confirmed is gone from the
    screen; Moved when Herdr counted another turn; Unconfirmed when the command was typed without Codex confirming
    it. The handoff never continues on another model as if nothing happened. Errors of look() pass through for
    the caller's own retry rules; an error of send() is settled from the screen.
    """
    if not wanted(transcript):
        return Result("not-needed", view)
    entry = dict(saved) if isinstance(saved, dict) else {}

    def record(**fields):
        entry.update(fields)
        if save:
            save(dict(entry))

    ready(view, check, done_ok, "just before the model command")
    shown = selections(view[3])
    if shown and shown[-1] != squeezed(CONFIRMATION):
        # Whoever chose it, in this chat it is the latest word: theirs stands.
        raise Stop("Another model was selected in the fresh chat; the handoff does not replace it.")
    if shown:
        record(outcome="confirmed")
        log("model switch: the chat's latest selection already is the confirmation; nothing typed")
        return Result("already", view)
    if entry.get("outcome") == "confirmed":
        # Gone after a manual /clear or /new, or scrolled away: the screen cannot say which, so nothing is typed.
        raise Stop("The model selection this handoff saw confirmed is no longer on the screen (a manual /clear or "
                   "/new, or it scrolled away); the command was not typed again.")
    if entry.get("outcome") == "unconfirmed":
        raise Unconfirmed(unconfirmed(entry.get("why"), "an earlier attempt of this handoff"))
    pending = bool(entry.get("intent_at"))  # typed by an earlier attempt that never saw the outcome
    sends = entry.get("sends", 0) if pending and type(entry.get("sends")) is int else int(pending)
    # Without the counts from before that command, only what the screen gains from now on can speak.
    base = (baseline(entry.get("before")) or counts(view[3])) if pending else None
    while True:
        if pending:
            log("model switch: the command was typed earlier; reading its outcome without typing")
            pending = False
        else:
            sends += 1
            base = counts(view[3])
            record(command=COMMAND, intent_at=time.time(), turn=view[1], sends=sends, before=base, outcome=None)
            try:
                sent = send(COMMAND, ("--if", "idle") if view[0] == "idle" else ())
            except (subprocess.SubprocessError, ValueError, OSError) as error:
                sent = {"error": type(error).__name__, "code": getattr(error, "returncode", None)}
            record(sent_at=time.time(), result=sent)
            log(f"model command sent: {json.dumps(sent)}")
            if isinstance(sent, dict) and sent.get("started"):
                raise Stop("The model command started a turn in the fresh chat (it was submitted as a prompt).")
        verdict, view = observe(view, look, check, done_ok, CONFIRM_WAIT, base)
        if verdict == "confirmed":
            record(outcome="confirmed")
            log(f"model switch: Codex confirmed {MODEL} {EFFORT} for this chat only")
            return Result("confirmed", view)
        if verdict != "starting" or sends >= MAX_SENDS:
            record(outcome="unconfirmed", why=verdict)
            log(f"model switch: not confirmed ({verdict}); the continuation is not sent")
            raise Unconfirmed(unconfirmed(verdict, "the command"))
        log("model switch: Codex said the session was still starting; typing the command once more")
        again, turn = time.monotonic() + RETRY_PAUSE, view[1]
        while True:  # every frame until then has to be fit for typing; none is waited out
            time.sleep(POLL)
            view = look()
            ready(view, check, done_ok, "just before the model command was typed again")
            if view[1] != turn:
                raise Moved(f"Herdr counted another turn just before the model command was typed again ({turn} to {view[1]}).")
            if time.monotonic() >= again:
                break
