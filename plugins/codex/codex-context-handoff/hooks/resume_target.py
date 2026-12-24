"""Create the clean chat that a handoff continues in, to be opened with Codex's own `/resume <id>`.

A chat that Codex opens with /clear starts without the tools of an active Goal; a chat that is resumed has them.
create() therefore asks Codex itself for a new, empty chat and returns its id: it runs `codex app-server` for a
moment, starts a thread in the same folder and on the same model, mode and permissions as the original chat's last
turn, and adds one fixed line so that Codex saves the chat. No turn runs, no model is called, and nothing of the
original chat is passed on.

The new chat is never given more than the original had. A chat is created only for an original whose last turn
ran with the one combination that a new chat is known to get exactly (see options_of); anything else, such as
separate file or network rules or a named permission profile, is refused before Codex is asked for anything.
What Codex then saved must name the same approvals and permissions, both in the chat's turn record and in the
settings that `/resume` restores, or the chat is refused and not used. The saved chat is fingerprinted, so a
chat that changed after it was created is refused too.

Everything is done by Codex through its app-server protocol. This module never writes a transcript, a database
or a configuration file, and it reads only the transcripts it is pointed at. The thread is started without
naming the folder in the request (the server runs in it): naming it makes Codex 0.179.0 record the folder's
project as trusted in the person's configuration.

It does not import the handoff hook; the hook decides when a chat is created, keeps its id in the handoff's
ledger (so that a retry opens the same chat instead of creating another) and types the command.
"""

import hashlib
import json
import os
import re
import select
import subprocess
import time
from collections import namedtuple

THREAD = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}\Z")
EFFORT = re.compile(r"[a-z][a-z0-9_-]{0,31}\Z")
APPROVALS = ("never", "on-request", "on-failure", "untrusted")
SANDBOXES = ("read-only", "workspace-write", "danger-full-access")
REVIEWERS = ("user", "auto_review")
# The sandbox modes a new chat is created for, each with the one permission profile it must come with. Only what
# was measured to give a new chat exactly the original's permissions is here; every other mode or pairing is
# refused, because a chat started from a mode's name alone could get more than a narrower profile allowed.
SUPPORTED = {"danger-full-access": {"type": "disabled"}}
# What a turn's record must say about approvals and permissions, and all it may say (Codex 0.179.0). Any other
# field about them (separate file or network rules, a named profile) means rules that cannot be passed on.
GRANTS = ("approval_policy", "approvals_reviewer", "sandbox_policy", "permission_profile")
GRANT_WORDS = ("approval", "sandbox", "permission", "network", "writable")
# How the user-role items begin that Codex itself puts before a chat's first turn: the AGENTS.md instructions
# (headed with the folder they are for, or with nothing when only the person's own file applies) and the
# description of the environment.
PRELUDES = ("# AGENTS.md instructions for ", "# AGENTS.md instructions\n", "<environment_context>")
SERVER = ("app-server",)  # on standard input and output
CLIENT = "codex_context_handoff"
# The one line Codex needs in order to save the chat. A person never typed it; it only says what the chat is.
MARKER = "Codex Context Handoff: this chat was created to continue another chat. The handoff note follows."
# The same line for a chat that the launcher (bin/codex) opens instead of a new one.
LAUNCH_MARKER = "Codex Context Handoff: this chat was opened by the launcher."
# In place of Options: a chat for a full-access launch, on whatever model and effort Codex itself gives a new chat.
LAUNCH = "launch"
TIMEOUT = 6.0  # seconds creating a chat may take in all, the server's start and end included (a hook has 10)
EXIT_WAIT = 1.5  # of those, the seconds kept for the server to end by itself once its input closed
MAX_REPLY = 16 * 1024 * 1024  # bytes of one line from the server
TAIL = 1024 * 1024

Options = namedtuple("Options", "model effort approval sandbox reviewer grants")
Options.__doc__ = """What a chat's last turn ran with, as its record names it: model, reasoning effort (None for the
model's own), approval policy, sandbox mode, approvals reviewer, and `grants`: all the record says about
approvals and permissions, as one canonical string to compare. Made by options_of()."""
Target = namedtuple("Target", "id path model effort options digest")
Target.__doc__ = """A created chat: its thread id, the transcript Codex saved for it, the model and effort Codex
reported for it, the Options it was checked against, and the fingerprint of the transcript as it was created."""


class Refused(RuntimeError):
    """No chat to resume: Codex did not create one as asked, or the chat is not the clean one that was created.
    The message never holds what Codex wrote, only fixed words and the names of fields."""


def last_turn(transcript, tail=TAIL):
    """The payload of the chat's last turn_context row, or None when it has none or the latest cannot be read
    (never an earlier turn's instead)."""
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
                return None
            if not isinstance(row, dict):
                return None
            if row.get("type") != "turn_context":
                continue  # another kind of row that names the type
            return row["payload"] if isinstance(row.get("payload"), dict) else None
        if not start:
            return None
        tail *= 4


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def options_of(turn):
    """Options from a turn_context payload, or None when a new chat cannot be given exactly what the turn ran
    with. Accepted is only: a model and effort by name, a one-word approval policy, a reviewer, a sandbox mode in
    SUPPORTED with nothing but its name, and exactly that mode's permission profile. Refused are a sandbox with
    settings of its own, any other mode, a profile that is not the mode's (a narrower one under a wider mode's
    name), a named profile, separate file or network rules or any other field about approvals and permissions,
    an older record without a profile, and values of another shape. Nothing is guessed, rounded or widened."""
    if not isinstance(turn, dict):
        return None
    model, effort, approval, sandbox, reviewer = (
        turn.get(key) for key in ("model", "effort", "approval_policy", "sandbox_policy", "approvals_reviewer"))
    if not isinstance(model, str) or not MODEL.fullmatch(model):
        return None
    if effort is not None and (not isinstance(effort, str) or not EFFORT.fullmatch(effort)):
        return None
    if not isinstance(approval, str) or approval not in APPROVALS:
        return None
    if not isinstance(reviewer, str) or reviewer not in REVIEWERS:
        return None
    if not isinstance(sandbox, dict) or set(sandbox) != {"type"}:
        return None
    if not isinstance(sandbox["type"], str) or sandbox["type"] not in SUPPORTED:
        return None
    if turn.get("permission_profile") != SUPPORTED[sandbox["type"]]:
        return None
    for key, value in turn.items():
        about_grants = isinstance(key, str) and any(word in key for word in GRANT_WORDS)
        if about_grants and key not in GRANTS and value is not None:
            return None
    return Options(model, effort, approval, sandbox["type"], reviewer, canonical({key: turn[key] for key in GRANTS}))


def source_options(transcript):
    """Options of the chat's last turn, or None (see options_of)."""
    return options_of(last_turn(transcript))


def executable_of(pid):
    """The program a running process was started from, as an absolute path, or None: so that the chat is created
    by the very Codex that runs in the terminal, not by whatever `codex` is first on the path."""
    if type(pid) is not int or pid <= 0:
        return None
    try:
        path = os.readlink(f"/proc/{pid}/exe")
    except OSError:
        try:
            done = subprocess.run(["ps", "-p", str(pid), "-o", "comm="], capture_output=True, text=True, timeout=2)
        except (OSError, subprocess.SubprocessError):
            return None
        path = done.stdout.strip() if done.returncode == 0 else ""
    return path if os.path.isabs(path) and os.path.isfile(path) and os.access(path, os.X_OK) else None


def resume_command(thread):
    """Codex's own command that opens the chat in the terminal app. Only a well-formed id is ever typed."""
    if not isinstance(thread, str) or not THREAD.fullmatch(thread):
        raise Refused("The chat's id is not a thread id.")
    return f"/resume {thread}"


def squeezed(value):
    """A mode's name without case and separators: Codex spells the same mode `danger-full-access` in a turn's
    record and `dangerFullAccess` in an answer."""
    return re.sub(r"[^a-z0-9]", "", value.lower()) if isinstance(value, str) else None


class Server:
    """One `codex app-server` on standard input and output, asked one request at a time, all before `deadline`
    (a time.monotonic() value); what is left of it at the end, EXIT_WAIT kept back, is how long the server may
    take to end by itself."""

    def __init__(self, command, cwd, deadline, env=None, stderr=None):
        environment = dict(os.environ if env is None else env)
        # The server is not the Codex of a Herdr terminal; no hook in it may take itself for one.
        environment.pop("HC_TERMINAL_ID", None)
        self.deadline = deadline
        self.buffer = b""
        self.next = 0
        self.process = subprocess.Popen(
            [*command, *SERVER], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL if stderr is None else stderr, cwd=cwd, env=environment,
        )

    def write(self, message):
        try:
            self.process.stdin.write(json.dumps(message).encode() + b"\n")
            self.process.stdin.flush()
        except (OSError, ValueError):
            raise Refused("Codex's app-server closed its input.") from None

    def line(self):
        """The next line from the server, or Refused at the deadline or when the server ended."""
        fd = self.process.stdout.fileno()
        while b"\n" not in self.buffer:
            left = self.deadline - EXIT_WAIT - time.monotonic()
            if left <= 0:
                raise Refused("Codex's app-server did not answer in time.")
            if not select.select([fd], [], [], left)[0]:
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                raise Refused("Codex's app-server ended before it answered.")
            self.buffer += chunk
            if len(self.buffer) > MAX_REPLY:
                raise Refused("Codex's app-server sent a line that is too long.")
        line, _, self.buffer = self.buffer.partition(b"\n")
        return line

    def request(self, method, params):
        """The result of one request. An error answer is Refused, by the method's name and Codex's error code."""
        self.next += 1
        number = self.next
        self.write({"id": number, "method": method, "params": params})
        while True:
            try:
                message = json.loads(self.line())
            except ValueError:
                continue  # not a protocol line
            if not isinstance(message, dict):
                continue
            if "method" in message:
                if "id" in message:  # a request to this client: it offers nothing, and says so
                    self.write({"id": message["id"], "error": {"code": -32601, "message": "not supported"}})
                continue  # a notification
            if message.get("id") != number:
                continue
            if "error" in message or not isinstance(message.get("result"), dict):
                error = message.get("error")
                code = error.get("code") if isinstance(error, dict) and type(error.get("code")) is int else "none"
                raise Refused(f"Codex's app-server refused {method} (code {code}).")
            return message["result"]

    def notify(self, method):
        self.write({"method": method})

    def close(self):
        """End the server: close its input and let it end by itself until the deadline. True when it did; else
        the process is ended, and what it had not saved yet is not known."""
        for stream in (self.process.stdin, self.process.stdout):
            try:
                stream.close()
            except OSError:
                pass
        try:
            self.process.wait(timeout=max(self.deadline - time.monotonic(), 0.2))
            return True
        except subprocess.TimeoutExpired:
            pass
        for end in (self.process.terminate, self.process.kill):
            end()
            try:
                self.process.wait(timeout=1.0)
                break
            except subprocess.TimeoutExpired:
                continue
        return False


def reported(answer):
    """(model, effort, approval, sandbox, reviewer, no named permission profile) as thread/start's answer states
    them, in a turn record's spelling where they match one (None where they match none)."""
    sandbox = answer.get("sandbox")
    kind = squeezed(sandbox.get("type")) if isinstance(sandbox, dict) else None
    approval, reviewer = squeezed(answer.get("approvalPolicy")), answer.get("approvalsReviewer")
    return (
        answer.get("model"), answer.get("reasoningEffort"),
        next((name for name in APPROVALS if approval is not None and squeezed(name) == approval), None),
        next((name for name in SANDBOXES if kind is not None and squeezed(name) == kind), None),
        reviewer if isinstance(reviewer, str) else None,
        answer.get("activePermissionProfile") is None,
    )


def differing(options, got):
    """The names of what Codex would run the chat with that is not what was asked for."""
    names = ("model", "effort", "approval", "sandbox", "reviewer", "permission profile")
    wanted = tuple(getattr(options, name) for name in names[:5]) + (True,)  # options_of() takes no named profile
    return [name for name, left, right in zip(names, wanted, got) if left != right]


def fingerprint(path):
    """The SHA-256 of a file's bytes, or None when it cannot be read."""
    try:
        with open(path, "rb") as stream:
            return hashlib.sha256(stream.read()).hexdigest()
    except (OSError, TypeError, ValueError):
        return None


def configuration(environment):
    """The fingerprint of the person's Codex configuration file in the Codex home that `environment` names."""
    home = environment.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
    return fingerprint(os.path.join(home, "config.toml"))


def same_folder(left, right):
    try:
        return os.path.realpath(left) == os.path.realpath(right)
    except (OSError, TypeError, ValueError):
        return False


def create(cwd, options, *, pid=None, command=None, codex_home=None, timeout=TIMEOUT, marker=MARKER, version="0",
           env=None, stderr=None):
    """Have Codex create a clean chat in `cwd` that runs with `options`, and return it as a Target.

    `options`: from source_options() or options_of(), the original chat's last turn; or LAUNCH, for a chat that
    continues none: it names no model, effort or reviewer, only the full access of the launcher's own flag, and
    what Codex answers is what the saved chat must then hold. `pid`: the Codex process of
    the terminal; the chat is created by the same program (executable_of). `command` instead names the program
    and its first arguments. `codex_home`: the Codex home to create the chat in (the environment's when None).
    `timeout`: seconds for everything; past it Refused is raised. `marker`: the one line added so that Codex
    saves the chat. `env`: the environment to run Codex in (this process's when None). `stderr`: where the
    server's own messages go (nowhere when None).

    Options that options_of() would not make are refused before Codex is started. The thread is then first only
    started, which saves nothing: when Codex would run it with another model, effort, approval policy, sandbox,
    reviewer or a named permission profile, or in another folder, Refused is raised and no chat is left behind.
    Only then is the line added, and what Codex saved is read back and checked (see check): its approvals and
    permissions must be exactly the original's, never wider. Raises Refused when Codex does not answer in time,
    refuses, saved something else than the clean chat that was asked for, or changed the person's configuration
    file meanwhile; a chat that was saved by then stays, unused. The caller keeps the returned Target (see
    to_record) before typing anything, and checks it again with check() before it types `/resume`.
    """
    deadline = time.monotonic() + (timeout if isinstance(timeout, (int, float)) and timeout > 0 else 0)
    launch = isinstance(options, str) and options == LAUNCH
    if not launch and (not isinstance(options, Options) or options_of(turn_of(options)) != options):
        raise Refused("The options for the new chat are not ones a chat can be started with.")
    if not isinstance(cwd, str) or not os.path.isabs(cwd) or not os.path.isdir(cwd):
        raise Refused("The folder for the new chat is not an existing absolute path.")
    if not isinstance(marker, str) or not marker.strip() or len(marker) > 2000:
        raise Refused("The line that makes Codex save the chat is empty or too long.")
    if command is None:
        program = executable_of(pid)
        if program is None:
            raise Refused("The Codex program of this terminal could not be found.")
        command = (program,)
    environment = dict(os.environ if env is None else env)
    if codex_home is not None:
        if not isinstance(codex_home, str) or not os.path.isabs(codex_home) or not os.path.isdir(codex_home):
            raise Refused("The Codex home for the new chat is not an existing absolute path.")
        environment["CODEX_HOME"] = codex_home
    settings = configuration(environment)
    try:
        server = Server(command, cwd, deadline, environment, stderr)
    except (OSError, ValueError, TypeError):
        raise Refused("Codex's app-server could not be started.") from None
    ended = False
    try:
        server.request("initialize", {"clientInfo": {"name": CLIENT, "title": "Codex Context Handoff", "version": version}})
        server.notify("initialized")
        # No "cwd": the server runs in the folder, and naming it would have Codex record the project as trusted.
        if launch:
            start = {"ephemeral": False, "approvalPolicy": "never", "sandbox": "danger-full-access",
                     "threadSource": "user"}
        else:
            start = {"ephemeral": False, "model": options.model, "approvalPolicy": options.approval,
                     "approvalsReviewer": options.reviewer, "sandbox": options.sandbox, "threadSource": "user"}
            if options.effort is not None:
                start["config"] = {"model_reasoning_effort": options.effort}
        answer = server.request("thread/start", start)
        thread = answer.get("thread") if isinstance(answer.get("thread"), dict) else {}
        identity = thread.get("id")
        if not isinstance(identity, str) or not THREAD.fullmatch(identity):
            raise Refused("Codex's app-server started a thread without a thread id.")
        got = reported(answer)
        if launch:
            options = options_of({
                "model": got[0], "effort": got[1], "approval_policy": "never", "approvals_reviewer": got[4],
                "sandbox_policy": {"type": "danger-full-access"},
                "permission_profile": SUPPORTED["danger-full-access"]})
            if options is None:
                raise Refused("Codex did not say what the new chat would run with; no chat was saved.")
        if differing(options, got):
            raise Refused(f"Codex would run the new chat with another {', '.join(differing(options, got))}; "
                          "no chat was saved.")
        if thread.get("ephemeral") is not False or not same_folder(answer.get("cwd"), cwd):
            raise Refused("Codex would not save the new chat, or would run it in another folder; no chat was saved.")
        server.request("thread/inject_items", {"threadId": identity, "items": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": marker}]}]})
        read = server.request("thread/read", {"threadId": identity, "includeTurns": False})
        saved = read.get("thread") if isinstance(read.get("thread"), dict) else {}
        path = saved.get("path")
        if saved.get("id") != identity or not isinstance(path, str) or not os.path.isabs(path):
            raise Refused("Codex's app-server did not report where it saved the new chat.")
    finally:
        ended = server.close()
    if not ended:
        raise Refused("Codex's app-server did not end in time; whether it saved the new chat whole is not known.")
    if configuration(environment) != settings:
        raise Refused("Codex's configuration file changed while the new chat was created; the chat is not used.")
    target = Target(identity, path, got[0], got[1], options, fingerprint(path))
    check(target, cwd, marker)
    return target


def turn_of(options):
    """The fields of a turn record that Options name, for validating Options made elsewhere."""
    try:
        turn = dict(json.loads(options.grants))
    except (TypeError, ValueError):
        return None
    if not isinstance(turn, dict):
        return None
    turn.update(model=options.model, effort=options.effort)
    return turn


def to_record(target):
    """A Target as plain values for the handoff's ledger (ids, a path, option names and a fingerprint; nothing a
    chat said)."""
    return {"id": target.id, "path": target.path, "model": target.model, "effort": target.effort,
            "options": list(target.options), "digest": target.digest}


def from_record(record):
    """The Target a ledger record holds, or None when it is not one that to_record() made."""
    try:
        options = Options(*record["options"])
        target = Target(record["id"], record["path"], record["model"], record["effort"], options, record["digest"])
    except (KeyError, TypeError):
        return None
    whole = (isinstance(target.id, str) and THREAD.fullmatch(target.id) and isinstance(target.path, str)
             and isinstance(target.digest, str))
    return target if whole and options_of(turn_of(options)) == options else None


def rows(path, digest, limit=TAIL * 8):
    """The chat's transcript rows as (type, payload). Refused when it cannot be read whole or its bytes are not
    the ones `digest` is the fingerprint of."""
    try:
        if os.path.getsize(path) > limit:
            raise Refused("The new chat's transcript is larger than a chat without a turn can be.")
        with open(path, "rb") as stream:
            data = stream.read()
    except OSError:
        raise Refused("The new chat's transcript cannot be read.") from None
    if hashlib.sha256(data).hexdigest() != digest:
        raise Refused("The new chat's transcript changed after the chat was created.")
    found = []
    for line in data.split(b"\n"):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            raise Refused("The new chat's transcript has a line that is not a record.") from None
        if not isinstance(row, dict) or not isinstance(row.get("payload", {}), dict):
            raise Refused("The new chat's transcript has a line that is not a record.")
        found.append((row.get("type"), row.get("payload") or {}))
    return found


def message_text(payload):
    content = payload.get("content")
    parts = content if isinstance(content, list) else []
    return "".join(part.get("text", "") for part in parts if isinstance(part, dict) and isinstance(part.get("text"), str))


def restored_differs(event, target, cwd):
    """What is wrong with the settings a chat's `thread_settings_applied` record holds, which are the ones
    `/resume` restores, or None when they are exactly the chat's Options in the chat's folder."""
    options = target.options
    saved = event.get("thread_settings")
    if not isinstance(saved, dict) or event.get("thread_id", target.id) != target.id:
        return "are not this chat's"
    if saved.get("model") != options.model or saved.get("reasoning_effort") != options.effort:
        return "name another model or effort"
    mode = saved.get("collaboration_mode")
    if mode is not None:
        inner = mode.get("settings") if isinstance(mode, dict) else None
        if not isinstance(inner, dict) or inner.get("model") != options.model \
                or inner.get("reasoning_effort") != options.effort:
            return "name another model or effort"
    for key, value in saved.items():
        about_grants = isinstance(key, str) and any(word in key for word in GRANT_WORDS)
        if about_grants and value is not None and key not in (
                "approval_policy", "approvals_reviewer", "requested_approvals_reviewer", "permission_profile"):
            return "hold approvals or permissions the original chat did not have"
    asked = saved.get("requested_approvals_reviewer")
    if saved.get("approval_policy") != options.approval or saved.get("approvals_reviewer") != options.reviewer \
            or asked is not None and asked != options.reviewer \
            or saved.get("permission_profile") != SUPPORTED[options.sandbox]:
        return "are not exactly the original chat's approvals and permissions"
    roots = saved.get("runtime_workspace_roots")
    if not same_folder(saved.get("cwd"), cwd) or roots is not None and (
            not isinstance(roots, list) or not all(same_folder(root, cwd) for root in roots)):
        return "are for another folder"
    return None


def check(target, cwd, marker=MARKER):
    """Refused unless the transcript Codex saved for `target` is the clean chat that was created, unchanged.

    It must have the fingerprint it had when it was created, and hold, in this order: the chat's own header
    (this id, this folder, a person's chat); then only what Codex itself puts before a first turn (its tools and
    developer instructions, the folder's AGENTS.md instructions, the environment's description); then one turn
    record and one record of applied settings, both with exactly the model, effort, approvals and permissions of
    `target.options` (see options_of and restored_differs); and last the marker, the only thing added. Nothing
    else: no turn started, nothing from a model or a tool, no input after the marker.

    Read only. create() runs it; the caller runs it again right before it types `/resume`, also on a retry that
    finds the Target in its ledger. Once the chat has been resumed it is in use and no longer passes.
    """
    if not isinstance(target, Target) or not isinstance(target.id, str) or not THREAD.fullmatch(target.id):
        raise Refused("The chat's id is not a thread id.")
    if not isinstance(target.path, str) or not os.path.isabs(target.path) or not os.path.isfile(target.path):
        raise Refused("The new chat has no saved transcript.")
    if not isinstance(target.options, Options) or options_of(turn_of(target.options)) != target.options:
        raise Refused("The options to compare the new chat with are not ones a chat is created for.")
    if not isinstance(target.digest, str):
        raise Refused("The new chat's transcript was not fingerprinted when it was created.")
    found = rows(target.path, target.digest)
    meta = found[0][1] if found and found[0][0] == "session_meta" else None
    if meta is None or meta.get("id") != target.id:
        raise Refused("The saved transcript is not this chat's.")
    if not same_folder(meta.get("cwd"), cwd):
        raise Refused("The new chat was saved for another folder.")
    if meta.get("thread_source") != "user":
        raise Refused("The new chat was not saved as a person's chat.")
    body = found[1:]
    first = next((at for at, (kind, _) in enumerate(body) if kind in ("turn_context", "event_msg")), len(body))
    for kind, payload in body[:first]:
        if kind == "world_state":
            continue
        role = payload.get("role") if payload.get("type") == "message" else None
        if kind == "response_item" and (payload.get("type") == "additional_tools" or role == "developer"):
            continue
        if kind == "response_item" and role == "user" and message_text(payload).startswith(PRELUDES):
            continue
        raise Refused("The new chat holds something before its first turn that Codex does not put there.")
    rest = body[first:]
    if len(rest) != 3 or sorted(kind for kind, _ in rest[:2]) != ["event_msg", "turn_context"]:
        raise Refused("The new chat is not empty: it holds more than its settings and the line it was created with.")
    turn = next(payload for kind, payload in rest[:2] if kind == "turn_context")
    event = next(payload for kind, payload in rest[:2] if kind == "event_msg")
    saved = options_of(turn)
    if saved is None or saved.grants != target.options.grants:
        raise Refused("The new chat's saved approvals and permissions are not exactly the original chat's.")
    if saved != target.options:
        raise Refused("The new chat's saved model or effort is not the original chat's.")
    if event.get("type") != "thread_settings_applied":
        raise Refused("The new chat is not empty: something happened in it.")
    wrong = restored_differs(event, target, cwd)
    if wrong:
        raise Refused(f"The settings that resuming the new chat restores {wrong}.")
    kind, last = rest[2]
    if kind != "response_item" or last.get("type") != "message" or last.get("role") != "user" \
            or message_text(last) != marker:
        raise Refused("The new chat does not end with exactly the one line it was created with.")
