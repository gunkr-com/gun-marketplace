# Codex Context Handoff

**English** · [한국어](README.ko.md)

When an opted-in Codex CLI chat crosses 40% of its effective context window, the plugin checks for work that can continue. It records a handoff and opens a fresh chat in the same Herdr terminal. The current worktree and the terminal's existing Herdr child workers stay available, and the fresh chat confirms that it read the note and reviewed those workers (0.6.0).

## Install and enable

Requires Codex CLI, Herdr CLI (`hc`), and Python 3. The terminal automation uses the English Codex CLI prompt and Herdr's turn counter and status time (`hc get` fields `turn` and `status_ms`, present in Herdr 0.1.20). Tested on macOS with Codex CLI 0.169.0 and Herdr 0.1.21 (0.6.0 live checks; earlier releases with Codex CLI 0.167.2 and Herdr 0.1.20). The 0.6.0 live checks covered a worker message during the cancellation window, a worker message right after `/clear` held in the fresh chat, and a Goal recreated and completed there.

```bash
codex plugin marketplace add gunkr-com/gun-marketplace
codex plugin add codex-context-handoff@gun-marketplace
```

Open a new Codex CLI session. Review the plugin's `Stop`, `PreToolUse`, `PostToolUse`, and `UserPromptSubmit` hooks in `/hooks` before trusting them. A plugin update that changes the hooks must be trusted again; 0.4.0 adds `PreToolUse`, and until it is trusted the tool-call gate below does not run. Trust 0.8.0 again after updating.

Install changes as a new plugin version and trust its hooks again. Do not edit the installed copy under `~/.codex/plugins/cache/`: Codex then treats the plugin as changed ("hook approval required") and skips its hooks until they are trusted again, so a handoff can lose its note silently (its `Stop` hook never runs). A chat keeps the hooks it loaded at start; new behavior applies to chats started (or resumed) after the update is installed and trusted.

To update:

```bash
codex plugin marketplace upgrade gun-marketplace
codex plugin add codex-context-handoff@gun-marketplace
```

Recent changes are in the [changelog](../../../CHANGELOG.md).

## Start Codex through the launcher

The hooks act only when Codex runs in the foreground of a Herdr terminal with `--no-daemon` and `CODEX_CONTEXT_HANDOFF=1`. The plugin ships a launcher, `bin/codex`, that adds both. It also gives Herdr agent terminals a full-access default (below) and runs the plugin's own helpers (Goals, Restore checklist). Put it ahead of the real `codex` on your `PATH`, for example:

```bash
ln -s "$PWD/plugins/codex/codex-context-handoff/bin/codex" ~/.local/bin/codex
hash -r   # zsh and bash cache the old codex path until a rehash or a new shell
```

Inside a Herdr terminal (`HC_TERMINAL_ID` is set), the launcher changes only interactive launches and sets `CODEX_CONTEXT_HANDOFF=1` for them:

- `codex [options] [prompt]` gets `--dangerously-bypass-approvals-and-sandbox --no-daemon` before the other arguments.
- `codex [options] resume|fork ...` gets them right after the subcommand, which has its own flags.
- Full access is the existing default for Herdr agent terminals. An explicit permission choice on the command line wins and the bypass flag is not added: `-s`/`--sandbox`, `-a`/`--ask-for-approval`, `--approve-for-me`, `-p`/`--profile`, or `-c` with `sandbox_mode`, `approval_policy`, `approvals_reviewer`, `profile`, `default_permissions` or `permissions[.*]`. A bypass flag already present (or `--yolo`) is not repeated.
- Your model and other flags are kept. An explicit `--no-daemon` is not repeated in the same place.
- `CODEX_CONTEXT_HANDOFF=0` turns off the handoff only; full access and `--no-daemon` still apply.
- `CODEX_HERDR_FULL_ACCESS=force` (set by `codex-herdr`) applies the same rules outside Herdr and is removed before Codex starts.

In a folder you list yourself, a plain `codex` can also open a chat that has Codex's Goal tools from its first turn; see "Goal tools from the start". Everything else runs the real `codex` unchanged: `exec`, `review`, `app-server`, `plugin`, `agents`, and other subcommands; `--help`, `--version`, and `--remote` anywhere before `--`; an `-i` image list followed by a subcommand name; and launches outside Herdr. The launcher finds the real `codex` by skipping itself and any copy of itself on `PATH`. The exceptions are the plugin's own helpers, `codex context-handoff request-transfer` (see Goals) and `codex context-handoff workers|restored|status` (see Restore checklist and Herdr workers), which never start Codex.

Goal tools from the start need the launcher to find `hooks/resume_target.py` beside its own `bin` folder (symlinks are followed). Link to it as above, or copy `bin/` and `hooks/` together into one versioned folder and link `~/.local/bin/codex` to the `bin/codex` there. A copy of `bin/codex` alone still does everything else.

Without the launcher, start Codex with `CODEX_CONTEXT_HANDOFF=1 codex --no-daemon` (or `codex resume --no-daemon <id>`).

The launcher cannot change a Codex process that is already running. A chat started with plain `codex` runs its hooks in the Codex daemon, whose environment can name another Herdr terminal, and the plugin does not guess the right one. Exit that chat and reopen it with `codex resume <session-id>` in the Herdr terminal. `handoff status` tells you when this is needed.

## Turn it off or on for one chat

Submit one of these as the whole prompt. The hook blocks it, so it never reaches the model, and shows the result:

| Prompt | Effect |
| --- | --- |
| `handoff off` (also `handoff cancel`, `핸드오프 끄기`, `핸드오프 취소`) | Turns the handoff off for this chat and cancels a handoff that is armed or waiting to switch. |
| `handoff on` (also `핸드오프 켜기`) | Removes this chat's off setting. A cancelled handoff stays cancelled. |
| `handoff status` (also `핸드오프 상태`) | Shows the requested setting, whether the hooks can act in this process, and any pending handoff. |

The setting belongs to the chat's session ID; there is no global switch. Case and extra spaces are ignored, but quotes or any other words make it an ordinary prompt. These commands also work when the process was not started through the launcher, so `handoff status` can say that a restart is needed.

`handoff goal transfer on` (`핸드오프 목표 이전 켜기`) and `handoff goal transfer off` (`핸드오프 목표 이전 끄기`) turn Goal transfer on or off for the whole plugin; see below. `handoff status` also shows `Goal transfer: on since <time>` or `off`.

A prompt that asks to end the session goes to the model as usual and skips the handoff for that turn only: one that holds both words of `end session`, `세션 종료`, `session 종료` or `세션 end`, in any order, or one that is only `wrap up` or `마무리` (0.8.0). A message from another Herdr terminal never counts.

A prompt of exactly `handoff now` (`핸드오프 지금`) also goes to the model, and arms a handoff for that turn whatever the context use, with the request added to the model's context. It carries an active Goal along like the automatic transfer (Goal transfer must be on), leaves a Goal that is not active alone, and is refused with the reason when the chat is off, has a pending handoff, or cannot hand off.

## How it works

1. When a turn ends, a hook checks its latest token count against the reported context window. No tool call is stopped for a handoff since 0.8.0, unless you ask with `handoff now` or turn the gate on; see "Long turns". The calculation includes the tokens counted by the runtime, so it can differ from the CLI's display. The handoff starts once usage strictly exceeds the threshold (40% by default). For testing, set `CODEX_CONTEXT_HANDOFF_THRESHOLD` to a number between 0 and 100, exclusive.
2. Only with the gate on, and when it does not arm (a put-off attempt waiting for more context use, attempts used up, a Goal that is not active), the `PostToolUse` hook adds one note per turn to the model's context instead (not in Goal turns): reach a safe checkpoint and end the turn if work will remain. It does not change the tool result or interrupt a running tool.
3. When a turn past the threshold is about to finish, Codex gets one request to prepare a short handoff if the work can continue. Completed work, work waiting on the user or an approval, and a user ending the session finish normally. This also works when another plugin's `Stop` hook has already continued the turn. The hook saves the note locally under the plugin's data directory.
4. After the turn completes and the terminal shows an empty prompt, the plugin waits through a cancellation window of 10 seconds (`CODEX_CONTEXT_HANDOFF_GRACE` accepts 0 to 60). Typing anything, submitting any prompt, other chat history on screen (a manual `/clear` or `/new`), a moved Herdr turn, a dialog, or `handoff off` stops the switch; the status lines beneath the empty prompt may redraw (0.6.5). A verified Herdr worker message does not: it is held for the fresh chat (see "Herdr worker messages"). It checks again immediately before sending `/clear`. The "ready" message only means the note was saved; the switch reports a failure itself (see "Recovery").
5. After `/clear`, Codex can report itself busy while it starts MCP servers for the new chat, with only the empty welcome prompt on screen. The plugin waits for that startup, up to 150 seconds (`CODEX_CONTEXT_HANDOFF_STARTUP_WAIT` accepts 12 to 600), but only after it has seen this chat's `UserPromptSubmit` hook run in the same Codex process; otherwise it waits at most 12 seconds. During the wait, text in the prompt, any submitted prompt other than a verified worker message (including `handoff status`), a dialog, an error, a finished turn, or a second busy period stops the switch. A change that a worker message could explain waits 2 seconds for the prompt hook's record first. A worker message that Herdr submits while the new chat starts can hide the prompt line for a moment and reaches the prompt hook only after Codex sets up the chat's first turn (about 1.5 seconds in live checks). So in the first 5 seconds after `/clear` a busy screen with no prompt line does not stop the switch, unless it shows a draft. The switch also reads the new chat's own transcript. While a turn there has started with nothing in it yet, the switch keeps the takeover guard armed and waits for the prompt hook. With this chat's hook evidence and Codex busy, that wait shares the startup wait above (slow MCP servers can hold the hook back 20 seconds and more); without it, the limit is 10 seconds. A worker message held right at that limit gets 1 more second for Codex to finish its empty turn. The 20-second case is covered by automated tests that use Codex's recorded turn shape; no live check ran with a real 20-second hook delay. Content there that no held worker message explains stops the switch. The new chat must then stay idle at its empty prompt for 2 seconds, and never while such a turn is still open. A frame in which Codex only redrew its own status lines beneath the empty prompt is waited out instead of taken for a draft (0.6.6, see "Recovery"). So are the stars Codex 0.180 animates in a new chat's empty prompt (0.7.1, see "Recovery"): the 2 seconds start only after they end.
6. After a last check, the plugin submits the continuation prompt and verifies that the new chat receives it in the original worktree. The new chat runs it only if it arrives exactly as sent, before any other prompt, and before the switch stopped; otherwise it is blocked and the note is left for manual recovery. The continuation never changes after the note is written, so held worker messages cannot make it differ. The old chat remains accessible via `/resume`.
7. The receipt (`.received`) means the continuation arrived. The handoff counts as restored only when the fresh chat completes the note's restore checklist (see "Restore checklist").
8. The chat that receives the continuation is checked like any other from its first turn (0.3.0 skipped that whole turn, so a long first turn never handed off). It hands off again only past the threshold and at least 10 percentage points of context use after its first request (`CODEX_CONTEXT_HANDOFF_MIN_PROGRESS`, 0 to 90), however full it started (0.8.0; before, only a chat that started past the threshold), so handoffs cannot loop.

The hooks act only in an interactive root chat whose hook process descends from the foreground Codex process of the Herdr terminal, in the same worktree. The session source can be `cli`, or `vscode` for a chat first started through the daemon and later resumed with `--no-daemon`. The process check excludes IDE, daemon, `exec`, and subagent hooks.

The handoff includes the task, decisions, worktree, validation, next action, and the terminal's Herdr workers: for each live worker its ID, state and concrete pending use, or "no pending use" (0.6.2; see "Herdr workers"). The plugin stores its handoff notes and switch logs locally in `$PLUGIN_DATA/<old-session-id>/` (a `.goal.json` beside a note records a transferred Goal). If `$PLUGIN_DATA` is a symlink, the plugin uses the resolved directory, so two installs that share one data directory refer to the same note paths. The notes can contain project context. Review them before sharing. If a Codex update changes its transcript or prompt, the plugin can fall back to manual recovery.

## Long turns (0.5.0, off by default since 0.8.0)

**Since 0.8.0 a turn runs to its end.** A handoff starts where the turn ends, also for a chat with an active Goal, whose turns end one after another. A long turn can therefore pass the threshold by much; Codex's own auto-compaction (`model_auto_compact_token_limit`) is the limit there. Set `CODEX_CONTEXT_HANDOFF_MID_TURN=1` in the environment that starts Codex to have turns stopped at a tool call as described below. `handoff now` and the transfer helper still hold the turn they are used in.

A turn can run for an hour without ending, so a handoff requested only at Stop can come far too late (one chat with no Goal went from 40% to 52% in a single turn after the note). Since 0.5.0 the `PreToolUse` gate holds every chat, not only Goal chats:

- **No Goal:** at the first tool call past the threshold the gate denies that call (it never runs) and gives the handoff request, with its nonce, as the reason. No Goal transfer consent is needed and no Goal tool is called or mentioned.
- **Active Goal:** the Goal transfer described under Goals (consent needed).
- **Goal not active** (paused, blocked, limited, complete) or a Goal state that cannot be read: the gate does not arm; the Stop request and the note above apply as before.

Until the turn ends, a held ordinary handoff allows at most 3 tool calls to reach a safe checkpoint (`CODEX_CONTEXT_HANDOFF_CHECKPOINT_CALLS`, 0 to 10). Every tool call takes one, including each call nested in a code-mode `exec` script; each `exec` wrapper also takes one of 3 scripts and runs only while a checkpoint call is left, so scripts with no nested call are bounded too. Goal tools are denied. After 12 denied calls the gate gives up for the turn. The hold ends early, and the attempt is put off with a message, when a prompt, a steer, or a Herdr message that counts as your input arrives after the arm (even if the model then writes the note; a verified worker message does not count, see "Herdr worker messages"), when auto-compaction brings the context back under the threshold, when a Goal appears in the chat or the Goal state can no longer be read, or when the turn ends without the note (an interrupt). A turn is armed at most once: after a release it is not held again, however far its context grows. A later turn is held again only after 5 more percentage points of context use, three put-off attempts per chat; after that only the Stop request applies. If the turn ends without the note and without input after the arm, Stop asks once more with the same nonce (one of the handoff's 3 attempts, see "Recovery").

`handoff now` and the transfer helper hold their turn the same way, without the compaction release. A handoff armed with no Goal is never switched while a Goal exists in the old chat: capture, the grace window and the last check before the continuation all read the Goal state again, and an unreadable state stops the switch too. The Goal itself is never touched.

## Goals

A Codex Goal starts its next turn as soon as a turn ends, so a chat with an active Goal never reaches the idle prompt the switch needs. The plugin reads the Goal state from `<CODEX_HOME>/goals_1.sqlite` read-only (found from the transcript path) and never writes it or calls any Goal API. A Goal state it cannot read stops the handoff for that chat with one message; it is never treated as "no Goal".

- **No Goal:** the ordinary handoff, at the end of a turn (at a tool call with the gate on, see Long turns).
- **Goal not active** (paused, blocked, usage- or budget-limited, complete): the usual handoff, asking the model to leave the Goal alone. If the Goal changes during the handoff turn, nothing is handed off.
- **Active Goal that a fresh chat could not take:** with transfer on, the Goal moves to a chat that Codex creates and resumes (0.7.0); see "A Goal moves to a resumed chat". When that is not possible, no handoff request and no held tool call (0.6.8); see "Codex 0.179: a Goal stays, Persistent mode moves".
- **Active Goal, transfer off:** no handoff request. The chat shows once that it is waiting and Codex auto-compaction handles context. If transfer is turned on later, the chat's next Goal turn past the threshold gets the transfer request.
- **Active Goal, transfer on, at a tool call (0.4.0; only with the gate on since 0.8.0):** a Goal turn can run for hours, and a note in the model's context was not enough (one chat went from 40% to 82% in one turn). So the `PreToolUse` hook arms the transfer at the first tool call past the threshold: it denies that call (it never runs) and gives the request below as the reason. Until the turn ends, it allows `get_goal`, one `update_goal` with status `paused`, and at most 3 other tool calls to reach a safe checkpoint (`CODEX_CONTEXT_HANDOFF_CHECKPOINT_CALLS`, 0 to 10); `create_goal`, any other `update_goal`, and further work are denied. It reads the Goal DB at every call, so once the armed Goal is no longer active it denies everything but `get_goal` (code mode's `exec` included) until the model gives its final answer. A running tool is never interrupted. The hold ends early, and the attempt is put off with a message, when a prompt, a steer, or a Herdr message (verified worker messages included, by default) arrives before the pause (your input wins), when auto-compaction brings the context back under the threshold, or after 12 denied calls. A put-off attempt is retried after 5 more percentage points of context use, three attempts per chat at most; one that ends after the pause fails closed as described below. If the turn then ends without the note, its Stop hook asks once more with the same nonce. A handoff armed in a turn that ended without its note and without Stop (an interrupt) is settled the same way at the next hook check, so it never stays pending.
- **Active Goal, transfer on, at Stop:** the request also asks the model to call `get_goal`, then `update_goal` with `paused`, and print both results. The plugin checks the transcript after its own request (no prompt, steer or `/goal` change from you after it; exactly one `update_goal` and no `create_goal`; an active then a paused result for the same Goal from `update_goal`) and that the DB shows the same paused Goal (same Goal ID, budget, token count and time). It then saves the objective, the remaining token budget (if any) and the counters with the note, and switches. The fresh chat is asked to call `create_goal` with exactly that objective and `token_budget`; its next Stop checks the DB once, reminds at most once, and reports a mismatch without fixing it. Counters restart in the fresh chat; the note and the plugin data keep the per-chat and total counters.

For a request armed at a tool call, `handoff now` or the helper, the evidence is everything the transcript records after the arm (and the tool call that was running at the arm, if its output came after it), and the Goal read as active from the DB at the arm stands in for the printed active result. A Goal paused before the arm is never transferred: it is not active at the arm, so the handoff leaves it alone.

**Asked in words.** When you ask the model in words to pause the Goal, move it to a fresh chat and continue, the model runs `codex context-handoff request-transfer` from a tool call in that chat, as the only call in that tool call, before it touches the Goal. The launcher finds the chat's plugin data from `CODEX_THREAD_ID` (or `CODEX_SESSION_ID`) and the chat's own record `<chat>/.hook-script`, which the 0.4.0 `UserPromptSubmit` hook writes with its script path and the chat's Codex process. It runs that script only if that process is one of its own ancestors; the script checks the record again and then applies the hooks' own checks (opted-in foreground Herdr Codex, interactive root chat, `.off`, a turn still running, a user message in that turn, Goal transfer on for an active Goal), arms the transfer and prints the request with its nonce. The model then pauses the Goal and ends the turn with the note; the switch and the restore in the fresh chat are the same as above. The helper is a provenance step for a request you made, not a permission of its own: a refusal exits 2 with the reason, and the Goal must then be left untouched. The proof reads code-mode scripts with a bounded matcher (0.6.4): outside comments and ordinary strings, a Goal call is `tools.<Goal tool>(...)` or `tools["<Goal tool>"](...)` whose argument, if any, is a flat object of literals, printed directly (`text(await tools.goals__update_goal({status: "paused"}))`) or through a variable (`const result = await tools.goals__get_goal({}); store("x", result); text(result)`). A Goal tool named inside a string or a comment (a shell command, say) is not a call. Any other use of a Goal tool name (an alias, a computed argument, a `tools[...]` lookup) counts as a call but is never evidence, and a script the matcher cannot read (a template, a regular expression, a division, an unterminated string) and any other custom tool's input count every mention of `update_goal` or `create_goal`, so one beyond the single pause fails the transfer closed. The helper call and each Goal call therefore go in tool calls of their own. It needs the 0.4.0 hooks to have run once in that chat's current process (any prompt does it) and a chat that can write to the plugin data directory. A chat whose process still runs older hooks has no record and is refused before its Goal is touched; continue in a new chat started through the launcher.

Transfer needs two things: the plugin consent from `handoff goal transfer on` (stored in `$PLUGIN_DATA/goal-transfer.json`), and a standing instruction from you, for example in `~/.codex/AGENTS.md`, that the model may pause and recreate a Goal when this plugin's request contains a "GOAL TRANSFER" section. Since 0.4.0 that request can arrive as a Stop hook continuation, as the reason a tool call was denied, as hook-added context, or as the helper's output, and the instruction should say when to run the helper. For example:

> Codex Context Handoff may ask you to transfer the active Goal, in a Stop hook continuation, in the reason a tool call was denied, in hook-added context, or in the output of `codex context-handoff request-transfer`. When that message has a GOAL TRANSFER section with a HANDOFF READY nonce, call get_goal, pause the Goal with update_goal status paused, make no other Goal change, and end the turn with the marker line and the handoff note. In the fresh chat, call create_goal with exactly the arguments the plugin gives. When I ask in words to pause the Goal, move it to a fresh chat and continue, first run `codex context-handoff request-transfer` as the only call in its own tool call, then follow its output; do not ask me again. `handoff on` alone is not consent. `CODEX_CONTEXT_HANDOFF_GOAL=off` disables transfer whatever the file says, and `handoff off` disables everything for its chat.

Turning transfer off (or the environment kill switch) at any point before the fresh chat accepts the continuation stops the handoff: the capture, the grace window, the startup wait, the final check before the continuation and the fresh chat itself all check it again. In the fresh chat, a Goal with the exact objective and budget counts as recreated whatever its native status (it may already be complete). Any prompt submitted there before the Goal is recreated ends the check, except a verified worker message or a `handoff` control (0.6.0): the plugin does not remind the model later, and says that the old Goal stays paused.

**Goal tool names (0.6.4).** Codex groups the native Goal tools in the `goals` namespace; in Codex 0.177.4 code mode was seen calling them `tools.goals__get_goal`, `tools.goals__update_goal` and `tools.goals__create_goal`, where earlier builds used `tools.get_goal` and the like. 0.6.2 and 0.6.3 looked only for the older names, so a Goal paused with the newer ones failed the transfer closed with "no paused Goal in the tool output" and left the Goal paused. 0.6.4 accepts exactly the bare and `goals__` names (and a direct call in the `goals` or `functions` namespace, never an MCP tool) in the hooks and in the proof, pairs each output with its own call by call ID and kind, and ignores Codex's own rows without a call ID. The request asks for each Goal call as its own script containing only `text(await tools.<Goal tool>(...))`, with the literal status `"paused"`. The rest of the proof is unchanged: the Goal DB must still show the same paused Goal. A chat whose Goal was left paused by that failure can resume it with `/goal` and keep working there, or, with 0.6.4 loaded (restart through the launcher), submit `handoff now` while the Goal is active to transfer it. With the Goal still paused, `handoff now` hands off without it, and you can set the Goal again in the fresh chat.

Each chat gets at most one transfer that reaches the pause (a put-off attempt does not count; see above). If the model does not pause, or the pause cannot be verified, nothing is switched: an active Goal keeps running in the same chat, and a paused one stays paused with a message to resume it with `/goal`. A handoff cancelled after the pause also leaves the old Goal paused; the plugin never resumes a Goal. `handoff status` lists a Goal paused for a handoff that did not reach a fresh chat.

Live checks for 0.4.0 (isolated Codex home, shipped 40% threshold with a reduced context window) covered a nested `exec_command` denied by the gate with the full request, the native `get_goal` and `update_goal` that followed, and a below-threshold transfer asked for in words through the helper, recreated in the fresh chat with the exact remaining budget and continued natively to completion. Earlier live checks cover a 20-second MCP startup, draft and submitted-prompt takeover, a 0.2.0-to-0.3.0 handoff through shared plugin data, and an active Goal's pause, exact remaining-budget recreation and native continuation to completion. Goal checks used a test-only 1% threshold; the shipped default remains 40%. Concurrent Stop-hook provenance and long transcripts also have automated regression coverage.

## A Goal moves to a resumed chat (0.7.0)

Codex 0.179.0 gives a chat opened by `/clear` no Goal tools while a model with the `persistent` reasoning effort is offered, but a chat that is resumed keeps them, with its model, effort and permissions. From 0.7.0 an active Goal in that situation is no longer left behind at the threshold: it moves to a clean chat that Codex itself creates and opens with its own `/resume <id>`, in the same terminal and Codex process.

**When.** All of these hold, else the Goal stays as in 0.6.8 (next section):

- Codex's model list offers a model with the `persistent` effort (a list that is missing or unreadable is never enough).
- The Goal is active and Codex is counting its use.
- Goal transfer is on (`handoff goal transfer on`), and the Goal's token budget is not used up.
- The original chat's last turn ran with settings a new chat can be given exactly: full access (`danger-full-access` with the permission profile Codex records for it), a one-word approval policy and a reviewer. A chat in a read-only or workspace-write sandbox, with a named or managed permission profile, or with separate file or network rules keeps its Goal.

**What happens.**

1. *Before the Goal is touched*, the hook asks Codex for the chat: it runs `codex app-server` (the same program as the terminal's Codex) for a moment in the chat's folder, starts a thread on the model, effort, approval policy, reviewer and sandbox of the original chat's last turn, and adds one fixed line so that Codex saves it. No turn runs and no model is called. The saved chat is read back: it must be empty and hold exactly those settings, never wider ones. If any of this fails, or takes more than about 6 seconds, nothing is armed and the Goal stays; the chat is told once why, and it is not tried again for 10 minutes (`handoff now` tries again at once).
2. The transfer then runs as before: the model pauses the Goal, the note is written with the exact objective and what is left of the budget, and the cancellation hold runs.
3. The switch checks that the created chat is still the untouched chat it created, reads the original chat once more, and types `/resume <id>` where it used to type `/clear`.
4. The continuation is sent as before. Its `UserPromptSubmit` hook runs it only in that very chat (by its id), on the original model, with the settings it was created with. In any other chat it is blocked and the handoff stops.
5. In the created chat no tool runs, a Goal tool included, until the turn's own record shows the original chat's model, effort, approvals and permissions, exactly. A turn that runs with anything else gets no tool at all, the Goal is not recreated, and the model is told to say so. Your own next prompt ends this check.
6. The chat recreates the Goal with the exact objective and remaining budget, as in every transfer.

Nothing of the original chat's context is copied: the created chat holds the one fixed line and then the continuation, which points at the note. The original chat keeps its paused Goal and can be opened again with `/resume <its id>`.

The model command of 0.6.8 is not typed on this route: the chat is created on the original chat's model and effort, whatever they are, and Codex restores them when it resumes the chat.

**Limits.**

- Only the settings named above are carried over, and only when they can be carried over exactly. Anything else (a service tier, a collaboration mode chosen for one chat, extra directories) starts as Codex resumes the chat.
- The created chat exists before the Goal is paused. If the handoff is cancelled or fails before `/resume`, the chat stays in Codex's list of chats, unused; the next attempt in the same original chat uses it again while it is still untouched. The plugin never deletes a chat.
- Creating the chat starts Codex once more for a moment (measured at well under a second with an empty Codex home; MCP servers and large instruction files add to it). The hook has 10 seconds in all.
- `/resume <id>` is typed key by key, like `/clear`: Herdr waits for a quiet moment and reports the turn and status it typed at. Input that arrives in that instant is caught by the same checks as before, and the handoff then stops; the terminal may already show the created chat, and the notice names the command that opens the original one.
- If Codex refuses `/resume` (for example because it does not find the chat), the original chat stays on screen, nothing more is typed, and the Goal stays paused there; resume it with `/goal resume`.
- The route was built against Codex CLI 0.179.0 (`/resume <id>`, `thread/start` of its app-server). `CODEX_CONTEXT_HANDOFF_RESUME=0` turns it off, and Goals then stay as in 0.6.8.

Automated tests replace the creation step and cover the choice of route, the switch, the receipt and the tool gate; the creation step has its own tests against a stand-in app-server. Live checks with Codex CLI 0.179.0 covered two consecutive handoffs (A to B to C) that kept the Goal's objective and remaining budget and the model in Persistent mode.

## Goal tools from the start (0.7.2)

Codex 0.179 and 0.180 open every new chat without Goal tools while the model list offers a model with the `persistent` effort. Codex adds that to its own request for the chat, after your settings, so `--enable goals`, `-c features.goals=true` and `[features] goals = true` in `config.toml` do not change it (checked in the 0.180.0 source; the two flags also in a live run). A Goal registered in such a chat from outside, for example through a separate `codex app-server`, reads as active but never runs: Codex counts no token for it, the model has no tool to pause it, and the handoff leaves it where it is. Do not register Goals that way.

A resumed chat has the tools. So in folders you choose, the launcher has Codex create an empty chat (the same step as in "A Goal moves to a resumed chat") and opens it with `codex resume <id>`.

**Turn it on** for a project, once, in your login home folder:

```bash
cd /path/to/project && pwd -P >> ~/.codex/context-handoff-goal-launch
```

The file holds one absolute folder per line; a line covers the folders inside it too. Lines that are not existing folders are ignored. Remove the line to turn it off. Only this file turns it on, in your login home whatever `HOME` and `CODEX_HOME` say: no file in a repository does, nor a variable that a project sets. The chat itself is created in the `CODEX_HOME` that Codex uses.

**When it applies.** Only to an interactive launch in a top-level Herdr terminal with no argument but `--dangerously-bypass-approvals-and-sandbox`, `--yolo` or `--no-daemon`. A prompt, a subcommand (`resume`, `fork`, `exec`, ...) or any other option (`-m`, `-c`, `-p`, `-s`, `-a`, `-C`, ...) keeps the launch as it was. A Herdr worker keeps its usual launch too: in a listed folder the launcher asks `hc get --json` about the terminal, and goes on only when it is live, has no `parent`, and is the one this launcher runs in. `CODEX_CONTEXT_HANDOFF=0` and `CODEX_CONTEXT_HANDOFF_RESUME=0` turn it off for a launch, and a `codex` started from another chat's tool call (`CODEX_THREAD_ID` or `CODEX_SESSION_ID` is set) keeps its usual launch.

**What stays the same.** The launcher names no model, effort, profile or reviewer: Codex uses your configuration, and the saved chat must hold exactly what Codex answered, with the full access a plain launch gets anyway. No model is called before your first prompt, and your configuration file is not changed. If Codex cannot create the chat, or that takes more than about 6 seconds, the launcher says so in one line and starts Codex as usual, without Goal tools. If `hc` does not confirm the terminal, or does not answer within 3 seconds, Codex starts as usual without a message.

**Limits.**

- `/clear` and `/new` still open a chat without Goal tools. That includes the handoff of a chat *without* an active Goal, which types `/clear`: the chat after it has none. A chat with an active Goal that Codex is counting moves with `/resume` (0.7.0) and keeps them. To get them back, exit and start `codex` again in the folder.
- The chat is saved before you type anything, with one fixed line that Codex needs in order to save it. A chat you leave unused, or one that failed the check after it was saved, stays in the list of chats, and `codex resume --last` can pick it.
- It does not repair a chat that is already open without Goal tools (see "A Goal that Codex is not running").

## Codex 0.179: a Goal stays, Persistent mode moves (0.6.8)

From 0.7.0 this section describes what happens when the route above does not apply.

Codex 0.179.0 opens every new chat, also the one after `/clear`, without its Goal tools while its model list offers a model with the `persistent` reasoning effort. Only a chat that is resumed or forked keeps them. A Goal paused for a fresh chat could then never be recreated there: 0.6.7 paused it (or held the turn for the pause), the fresh chat had no `create_goal`, and the work stopped.

**The Goal stays in its chat.** Before it arms anything for an active Goal, the plugin asks whether a fresh chat could take it. It reads Codex's own cached model list, `<CODEX_HOME>/models_cache.json`, with Codex's rule: a model shown in the picker, other than the reserve model, that lists `persistent`. When there is one, or the list is missing or unreadable, then:

- The `PreToolUse` gate holds nothing. The tool call runs, no Goal tool is requested, and nothing is recorded that would stop a later attempt.
- The chat shows once, per reason, that the Goal is left as it is and that Codex auto-compaction handles context. The advisory note that asks a turn to end soon is not added.
- `handoff now` and `codex context-handoff request-transfer` are refused with the reason, before the Goal is touched.
- A chat with no Goal, or with a Goal that is not active, hands off as before.
- Once the list offers no such model again, the same chat transfers its Goal as before.

**A Goal that Codex is not running.** An active Goal for which Codex has counted no token and no second, in a turn the Goal did not start, is what a Goal looks like in a chat whose Goal tools are missing (a chat opened as a new chat in Codex 0.179). Such a chat cannot pause its Goal, and a request to do so only ends the turn. The plugin treats it like the case above and adds the way back: exit Codex and reopen the chat with `codex resume <session-id>`, which keeps the Goal tools. This is evidence, not proof: a Goal set a moment ago looks the same until Codex counts its first use, and then the next check transfers it as usual.

**In the receiving chat.** A fresh chat that was asked to recreate a Goal and has none at its first `Stop` is reminded once, as before. If it still has none, the notice now names the chat whose Goal stays paused and how to resume it there (`codex resume <session-id>`, then `/goal resume`). Work that starts in the receiving chat without that Goal is recorded as `start-unconfirmed`, not `work-started`.

**Persistent mode moves.** The chat after `/clear` starts on Codex's configured model and effort. When the last turn of the original chat ran `gpt-6.3-astra` with the `persistent` effort, the switch types Codex's own `/model gpt-6.3-astra --reasoning=persistent` into the fresh, empty chat before the continuation, and waits for Codex's confirmation line ("Model changed to gpt-6.3-astra persistent for this session only"). The command changes that chat only; no configuration file is read or written. It runs under the same checks as the continuation (an empty prompt, the same Herdr turn, no draft, no other input), is typed once per handoff (once more only when Codex answers that the session is still starting), and is recorded in `.attempts.json` under `model`, so a retry of the switch does not type it again without proof. If Codex refuses the command or shows no confirmation within 10 seconds, the switch stops: the continuation is not sent, and the notice names the command to type yourself. The handoff never continues on another model as if nothing happened.

While the model is switched, the fresh chat is watched as before the continuation. A verified worker message that arrives then is held as usual and the switch settles again in the same chat, without typing the command twice. A draft, a dialog, your own prompt or `handoff off` stops the handoff. Neither the command nor the continuation is typed while anything but the empty placeholder is at the prompt, a worker message Herdr has pasted but not submitted included; the chat is read once more right before the continuation. If a draft typed at the last moment turns the command into an ordinary prompt, the `UserPromptSubmit` hook blocks it, so it never runs as a prompt, and the handoff stops.

**Limits.**

- A chat whose Goal stays is not kept near 40%: its context grows until Codex's own auto-compaction limit. The plugin does not type `/compact`, and it still never resumes a Goal.
- The model list is Codex's cache and can be older than the server's list. Codex keeps Goal tools for a new chat on its reserve model; the cache does not say which model a new chat gets, so the Goal stays in that case too.
- The rule was read from the Codex 0.179.0 source, and the plugin does not read the Codex version: an older Codex with the same model list keeps a Goal that it could have moved. If a later Codex changes the rule, a Goal may stay where it could have moved, or a transfer may start that the fresh chat cannot finish; that fresh chat then gets the reminder and the notice above, and the old Goal stays paused.
- Only `gpt-6.3-astra` in Persistent mode is carried over. Any other model or effort chosen for one chat starts from Codex's defaults in the fresh chat, as before.
- The model command adds about 7 seconds before the continuation (Herdr returns after the command ran, then the chat must stay unchanged for 2 seconds).
- A chat in which an earlier version already failed a transfer keeps that version's record and is not asked again; its Goal stays where that left it.
- A chat keeps the hooks it loaded at start, so all of this applies to chats started or resumed after 0.6.8 is installed and trusted.

Automated tests cover these paths with a synthetic model list, Goal DB and transcripts, and whole handoffs through the fake `hc`. Live checks with Codex CLI 0.179.0 covered a resumed chat with an active Goal past the threshold (its tool calls ran and the Goal stayed in the same chat) and two consecutive handoffs that kept Persistent mode.

## Herdr worker messages (0.6.0)

Herdr types a worker's message into its parent terminal like a person would, and Codex records it as user input with no sender information. Before 0.6.0 every such message after the arm put the handoff off, so one worker report could cancel it (a live chat lost its handoff to two worker reports this way). Now:

- **What counts as a worker message.** The whole prompt is exactly one envelope that herdr-core writes, `<hc from="t7[ name]"[ reach="..."]>...</hc>`, and Herdr's own record shows the sender as a descendant of this terminal (its `parent` chain, which Herdr sets once when a terminal starts), with the same name if one is given. Herdr's own notes about a direct child (`<hc>t7 name exited (exit 0). Read: hc read t7</hc>`, `is blocked`, `hit an error`) count when they fit that child's state, or, for a child removed since, its entry in this handoff's worker manifest. The hook asks Herdr once per run (`hc ls --json --all`, 3-second limit) and keeps its verdicts per handoff.
- **What still counts as your input.** Anything typed, a message mixed with other text, with more than one envelope or with a Herdr tag inside it, a message from this terminal's parent or an unrelated terminal (those give directions), an unknown or another machine's sender, and any message when Herdr cannot be read. `handoff off`, drafts and prompts keep stopping the handoff at once.
- **During a turn** (after the arm, before the note), verified worker messages do not put an ordinary handoff off; the model sees them and puts them in the note. For a Goal transfer they still count until the Goal is paused, matching the standing instruction that worker messages are intervening input. After the verified pause they no longer fail the transfer. A plugin file `$PLUGIN_DATA/goal-worker-input.json` with `{"policy": "exempt"}` lets them through before the pause too, once your instructions say so.
- **While the switch is pending** (after the note, until the fresh chat receives the continuation), a verified worker message is held: the hook blocks it, so it reaches neither chat, after appending it under a lock to `<state>.held.jsonl` and to the note under "Held worker message N" (long messages are cut in the note; the full text stays in the log). Each held message adds a new read token line to the note. Repeats are kept once in the note but still count as deliveries for the switch. Codex still records an empty turn for a blocked prompt (no message, no tool call, no model request) and Herdr counts it, so the switch accepts a later turn in the old chat only when it is such an empty, finished turn whose id the hold recorded; a turn with any content, or one no hold explains, is a takeover. After `/clear` the old chat may not have even that. After the receipt, worker messages reach the fresh chat as usual.
- **Never a request.** A Herdr message never authorizes `codex context-handoff request-transfer`, and it does not end the fresh chat's Goal restore or restore checklist.

**Limits.** This is evidence, not proof. Herdr pastes messages into the terminal and keeps no delivery log, and its `caller` is self-declared, so a person typing a well-formed envelope that names a real descendant, or a process inside a worker terminal, cannot be told apart from Herdr. A message from an unrelated terminal is caught by the ownership check. With `notes = false` in herdr-core's config, Herdr sends no envelopes and every message counts as your input. The cost of a misjudged message is bounded: the switch is not stopped by it, and its text is kept for the fresh chat.

## Recovery (0.6.0)

Each handoff has a ledger, `<state>.attempts.json`, with its phase, stages and attempts. A handoff gets 3 attempts in all: the first request, then each note re-prompt or switch retry takes one.

- **Note.** The final answer must start with the marker line and carry a note of at most 12,000 characters. A marker on a later line, another handoff's nonce, a repeated marker, an empty or oversized note gets one specific re-prompt with the same nonce (each reason once); so does a held turn that ended without a note. A Stop request answered with no marker at all is the model declining (the work is complete or needs you), as before. Your input after the arm always wins over a re-prompt. A note that is still missing closes the handoff with a visible message.
- **Before `/clear`.** If the old chat does not reach an empty, idle prompt in time, Herdr does not answer, or a held worker message changes the screen during the cancellation window, the switch waits for the next idle boundary (up to 60 seconds) and runs the whole cancellation window again. It does not wait for more context use.
- **A bad observation before `/clear` (0.6.5).** A screen read that Herdr reports incomplete, a frame without the footer prompt or a short status blip no longer stops the switch at once. After a moment for the prompt hook, the switch reads the chat again and retries at the next idle boundary only when it is provably the same chat: the same Codex process in the worktree at `done` or `idle`, the same Herdr turn, the same history and empty prompt as the screen the switch started from, no new turn in the old chat's transcript and no input that counts against the handoff, and the guard, consent and Goal unchanged. A retry needs that same history too, unless a worker message held in the old chat itself explains the difference and the old chat is still on screen. The `.log` names what changed (for example `screen unreadable`, `chat history`, `text in the composer`), never the screen's text. A draft, even one erased again, other history on a complete read (a manual `/clear` or `/new`), a moved Herdr turn or another process stays final.
- **`/clear`.** The phase is written before `/clear` is typed. If `hc keys` fails (or its reply is lost), the switch polls the screen through Codex's redraw: a fresh chat continues; the old chat, unchanged for a second and no earlier than 3 seconds after the attempt (0.6.5), retries; a failed read is read again until the 5-second deadline; Codex gone or anything else stops. `/clear` is never typed twice for one handoff.
- **After `/clear`.** A slow start or a held worker message in the fresh chat is retried in the same fresh chat, with no second `/clear`. That retry starts only after the held message's empty turn has finished. After a held message's empty turn Codex reports `done` instead of `idle`; the switch then checks the empty composer itself and sends the continuation without `--if idle`.
- **A passing frame at the empty prompt (0.6.6, widened in 0.6.7).** For a moment Codex can show its status lines moved, repeated or renewed right beneath the empty prompt, where a draft's second line would be, and Herdr can report a read incomplete. The switch waits up to 2 seconds for that to pass, sending nothing and with the takeover guard armed, but only from a fresh prompt it has already seen, at the same Herdr status, turn and status time (or as Codex's one startup period ends). Such a frame must show the exact placeholder in place and every line above it unchanged. A line beneath it that was not a status line before must be one on the next whole screen; otherwise it may have been a draft and the switch stops. The very same empty prompt must come back and stay idle for the full 2 seconds again. The check right before the continuation allows this once too. At most two such frames are waited out per handoff, within the original wait after `/clear`, and a wait that runs out after one is not retried. Text at the prompt is final at once, even erased again; so are a dialog, a choice, and a blank or partly drawn screen after the fresh prompt (a manual `/clear` or `/new` looks like that). `/clear` is never typed again.
- **Stars around the empty prompt (0.7.1).** Codex 0.180 animates small stars (one-dot braille characters) around the placeholder of a new chat's empty prompt (`tui.effects.starfield`). They end by themselves, after about 10 seconds in Herdr and 15 in a plain terminal, or for good at the first key. 0.7.0 took them for a draft and stopped after `/clear`. The switch now waits for them to end, with the takeover guard armed and nothing sent; the plain empty prompt must then stay idle for the full 2 seconds. That adds about 10 seconds to a handoff. Once such stars are certain (see below), the wait after `/clear` lasts at least 30 seconds from the first one, also without the prompt hook's evidence; if they still show at its end, the switch stops.
  - **Stars or a draft.** Only the exact placeholder with nothing but such stars and blanks around it counts, and at least one star must be where a draft cannot be: above the prompt line, or between `›` and the first word. Any other text is a draft and is final, even erased again. Stars without that proof must be followed by proven ones within 4 seconds.
  - **Narrow terminals.** From about 60 columns on, every measured star frame had that proof. At 30 to 40 columns some do not. If the last stars before the empty prompt, or the first ones seen right before the continuation, are such a frame, they cannot be told from a draft of the placeholder's own words that was just erased. The switch then stops and sends nothing, and the note stays for manual recovery.
  - **At the last check.** The first stars of a chat may start only right before the continuation; they are waited out once, separately from the passing frames above. Once the stars ended and the prompt settled, any that come back mean another new chat, and the switch stops.
- **A first screen without its prompt (0.6.7).** Right after `/clear` the new chat can show its header before its prompt. For up to 3 seconds the switch waits for the prompt, unless a prompt line, a dialog or a choice shows, or Herdr's turn or status changes in a way no startup explains. The prompt must then settle as usual.
- **What the log says about text in the prompt (0.6.6).** When a switch stops after `/clear` at text in the prompt or without a prompt in the footer, the `.log` names the kind (for example `other text, one line` or `the placeholder with a line directly beneath it`) and, for 3 seconds, whether it stays, changes or goes, unless the failure notice could already be shown at an empty prompt. It never contains the text. Stars are named too (`the placeholder among Codex's composer stars`, 0.7.1).
- **Continuation.** The phase is written before it is sent. Without a receipt the switch waits 20 more seconds, then looks at the evidence. Text in the composer, the continuation in the chat or in a new chat's transcript (the old chat's transcript is excluded), or a moved Herdr turn mean it may have arrived: it is not sent again and the switch stops. Only a continuation that provably never arrived (empty prompt, same turn, no transcript, no unexplained turn in the fresh chat, and the guard, consent and Goal unchanged) is sent again. A failed or incomplete read in that check is read again; one that stays unreadable stops without a second send (0.6.5). A continuation the fresh chat received wins over a failure the switch reports at the same moment: the receipt and the close are decided under one lock, so a handoff is never both received and closed, and the fresh chat writes its restore records before its receipt (0.6.5).
- **Did work start? (0.6.7)** After the new chat receives the continuation, the switch watches for up to 60 seconds. It reads new transcript entries as they arrive. An answer, reasoning or a tool call marks `work-started` in `.attempts.json`; for a handoff that moved a Goal, only once the receiving chat has recreated it (0.6.8), else `start-unconfirmed`. The separate `.restored` file confirms that the restore checklist is complete. The switch leaves a chat that is still working alone.
  - **One start prompt.** If the receiving turn ended with only the exact continuation, the plugin can send one start prompt. Its hook supplies the note location and the remaining restore steps. The same Codex process must show a stable, empty prompt for 2 seconds with the continuation still visible. Any observed draft, even if erased, another turn, a Stop reminder, `handoff off` or another pending handoff prevents the send. The new chat must have no Goal, the original chat and its Goal must be unchanged, Goal transfer must still be allowed when applicable, and at least one of the three attempts must remain.
  - **Concurrent input.** The terminal lock keeps other handoffs out during the last check and send. You can still type. When Codex reports `done`, Herdr cannot condition the send on that status. Text entered between the check and send can be submitted with the start prompt. The hook blocks the mixed prompt before it reaches the model, so you may need to enter your text again.
  - **Duplicate protection.** The hook accepts the start prompt once, within 30 seconds, only in the chat, terminal and process that received the handoff. A lost reply from Herdr never triggers another send. The plugin never restarts interrupted turns, turns refused by another hook, model requests without an answer, or turns with unrecognized records.
  - **What you see.** If the switch cannot confirm a start, look for `start-unconfirmed` in `.attempts.json`. The new chat's next hook shows a notice if another hook refused the receiving turn, the turn ended in an unknown way, no attempt remained, or the start prompt's turn ended empty, refused or unrecognized. Other outcomes are recorded only. These include a start prompt whose receipt was never seen (`not received`), whose turn never appeared in the transcript (`unseen`), or whose turn had yet to finish (`open`) after 30 seconds.
  - The Stop reminder usually runs first. Automated tests use synthetic records to exercise the extra start prompt. No live chat has needed it yet.
- **Model not confirmed (0.6.8).** When the fresh chat was to continue in Persistent mode and Codex did not confirm the model command, the switch stops after `/clear` with the fresh chat empty. The notice names the command; type it, then ask the chat to read the note. See "Codex 0.179: a Goal stays, Persistent mode moves".
- **Never retried:** your prompt or `handoff off`, a draft, a manual `/clear` or `/new`, a terminal that changed hands, a dialog or error, a new turn in the old chat, Goal or consent changes. A second launch of a handoff that already ended does nothing, and one that finds another handoff's switch running leaves it alone (0.6.5). A Goal paused for the handoff stays paused; resume it with `/goal`.
- **When it stops.** `.closed` records why, with the ledger summary. The notice is shown in the terminal at once if it is safe: the switch submits a fixed prompt, `Codex Context Handoff notice <id>`, once, with `hc send --if idle`, and only when the same Codex process is idle at an empty composer, its prompt hook is known to run, and no `/clear` or continuation is in flight. The plugin's own hook blocks that prompt (it never reaches the model) and shows the notice. Otherwise the notice waits for the next hook in that terminal. `handoff status` shows the last outcome. After a failed switch the chat does not hand off automatically again until 5 more percentage points of context are used; `handoff now` tries at once.

## Restore checklist (0.6.0)

The note ends with a checklist and a read token that appears only in the note file. Its commands name this installed plugin's launcher by absolute path, and the fresh chat runs them with `exec_command` and `login: false`: a login shell can drop the chat's environment (`HC_TERMINAL_ID`, `CODEX_THREAD_ID`, `CODEX_HOME`) and find another `codex` earlier on `PATH`, and the helpers then refuse (seen with Codex 0.169). The same applies to `codex context-handoff request-transfer`.

1. A transferred Goal is recreated first with `create_goal`; the helpers below refuse until it is.
2. Read the whole note, including held worker messages.
3. Review the workers and clean them up with the worker cleanup rule (below, 0.6.2), then run `codex context-handoff workers done`.
4. Run `codex context-handoff restored --token <the last Read token in the note>`. A token from before a held message was added is refused, so the fresh chat must read the final note. No message is held after the receipt, so the note is final by then.

The fresh chat's `Stop` hook reminds once if the restore is not confirmed, then reports once. Your own prompt in the fresh chat ends the reminder; a worker message or a `handoff` control does not. `codex context-handoff status` shows the stages, attempts and what is missing.

## Handoffs from 0.5.0 (0.6.1)

A chat that still runs the 0.5.0 hooks writes its note and starts a 0.5.0 switch, which sends the 0.5.0 continuation. If the fresh chat already runs these hooks, it receives that handoff instead of refusing it as mixed text. It does so only when the handoff's own files prove a 0.5.0 handoff (no restore file, worker manifest or attempt ledger, and the 0.5.0 switch's first log line for this terminal and process), and only for the exact 0.5.0 continuation. Every other check still applies: nonce, terminal, worktree, a fresh chat, Goal transfer still on, and no cancellation. Any other text is refused as mixed, and a repeat is refused as already delivered without cancelling the handoff that arrived.

Before the receipt, the plugin adds the restore checklist to the end of the note, with a new read token that appears only there. With a Goal, the first step is the exact `create_goal`. The fresh chat is told to recreate the Goal first and then follow the note's checklist. 0.5.0 recorded no worker manifest, so the first `codex context-handoff workers` (after the Goal is recreated) takes it from Herdr's current list; `restored` is refused until that review is done. While a 0.5.0 switch is pending, a worker message cancels the handoff as in 0.5.0 instead of being held, because that switch cannot retry. A 0.5.0 handoff whose fresh chat still runs 0.5.0 hooks stays entirely 0.5.0.

A live check with Codex CLI 0.169.0 and Herdr 0.1.21 covered this path: an unchanged 0.5.0 hook ran the source chat and its switch, and a 0.6.1 hook received the handoff in the fresh chat. A test harness chose which hook script ran, switching from 0.5.0 to 0.6.1 during the cancellation window. In that check:

- the Goal was recreated exactly, with `create_goal` as the first tool call;
- the checklist with its read token was added to the note, and the restore was confirmed;
- the worker manifest was taken at the first `workers` call, and the worker review finished;
- `/clear` was typed once.

The check does not show whether Codex itself loads newly installed hooks at `/clear` or only after a restart.

## Herdr workers (0.6.0)

Before the cancellation window the switch saves a manifest, `<state>.workers.json`: every live descendant of the terminal (nested workers included) and the descendants that finished during the old chat (newest 20), with address, parent, name, labels, working directory, program and pid, status, and a result location from a `result`, `report` or `output` label. Terminals the terminal did not start, its parent and siblings are never listed.

The fresh chat reviews them with these helpers, run from a tool call (the launcher finds the chat as for `request-transfer`, and the chat must be the one that received the handoff in the same Herdr terminal). Output is JSON; a refusal exits 2 with the reason.

| Command | Effect |
| --- | --- |
| `codex context-handoff workers` | Compares the manifest with Herdr now (live, finished, gone, or stale when the address now holds another terminal or ownership changed), saves each worker's screen and recent history to `<state>.workers-evidence/`, and lists undecided workers and newer workers outside the review. A running worker's history read is incomplete in Herdr; its current screen is saved instead and marked `scope: screen`. |
| `codex context-handoff workers decide <id> keep\|reuse --reason "..."` | Records the decision; nothing is done to the worker. |
| `codex context-handoff workers decide <id> close --reason "..." --result <where its result is>` | Ends a worker only if it is in the manifest, still owned with the same start time, pid and program, idle or done (`--cancel-working` for a busy, blocked or erroring worker after you decided its work can be dropped), has no live workers of its own, and has saved evidence. Right before the kill it saves a complete screen and history read and checks everything again; it then confirms the worker ended. A finished worker is recorded as `already-finished`. Running it again never kills twice. |
| `codex context-handoff workers done` | Needs saved evidence and a decision for every manifest worker that is live or finished, and no worker still running that was to be closed; writes `<state>.workers-report.json` and `.md`. |
| `codex context-handoff restored --token <token>` | Confirms the restore (see above). |
| `codex context-handoff status` | Stages, attempts, held messages and what is missing. |

Workers that keep running are kept and reviewed; the fresh chat does not wait for their results. Finished workers are not removed from Herdr (`hc rm`), so their screens and history stay available; cleanup means ending workers that are no longer needed, not deleting their history.

### Your own close command (0.8.0)

To have workers closed by a tool of yours, for example one that keeps a record or knows more reasons to keep a worker, name it in `~/.codex/context-handoff-worker-close`, in your login home: the program by its full path, then its arguments, one per line. In the arguments `{worker}`, which has to be there, `{terminal}` (this chat's terminal) and `{reason}` are filled in. No other file and no environment variable names the command:

```text
/usr/local/bin/close-worker
{worker}
--parent
{terminal}
--reason
{reason}
```

- `workers decide <id> close` runs it after its own checks, in place of `hc kill`. Exit 0 means closed, and the helper still confirms that with Herdr. Any other exit keeps the worker, with the command's output as the reason. A command that cannot be run, or a file that does not follow the rules above, closes nothing.
- The request for the handoff note then also asks the chat to close its finished workers with that command first, and to name in the note why each remaining worker was kept. Where the file does not follow the rules, it says so instead.
- Without the file the helper ends the worker itself, as before. It now does so as the worker's parent terminal, so Herdr types no exit note into that terminal's prompt.

### Worker cleanup rule (0.6.2)

The restore checklist, the `workers` output and the reminders give the fresh chat one rule for each listed worker. The plugin does not close anything on its own; the chat decides with the helpers above.

- **keep** a worker that is still active (status `working`, `blocked` or `error`, or no status), or one with a concrete retention reason: the user pinned it or asked to keep it, it serves a task or attempt that is still active, another owner manages it, or its lifecycle is genuinely ambiguous. The `--reason` names that status or reason. Labels that only show which tool or run started a worker are not a retention reason by themselves.
- **reuse** a worker only for a concrete pending use named in `--reason`: the result still awaited from it, or the next message the chat will send it. "Might be useful" is not a pending use.
- **close** a `done` or `idle` worker only when it has neither a concrete pending use nor a retention reason, after its result is captured (`--result` names the result file or location, or the note section that holds it). A retention reason wins over a close: a done or idle worker the user pinned, or one still assigned to an active task or attempt, is kept even when the chat has no next message for it. A finished worker is closed (recorded as `already-finished`, nothing removed) or kept.
- The cleanup never ends a working worker, so the checklist does not use `--cancel-working`; ending one stays a separate decision of the user. The chat never uses `hc kill`, `hc rm`, `kill` or another tool in place of the helper. If a close is refused (an incomplete read, a changed status, pid or program, live workers of its own, Herdr unreadable), the chat runs `workers` once more and retries once; if it is refused again, it keeps the worker with the refusal as the reason and says so.
- A screen-only snapshot (`scope: screen`) is enough to keep or reuse a worker; a close needs the helper's own complete read. If a done or idle Antigravity worker's scrollback reads incomplete (0.6.3), `--result` may name the absolute path to its saved, nonempty result file. The helper then accepts a complete current screen as the close evidence, after confirming through `hc get` that the worker is not pinned and is still the same idle or done Antigravity process, and checks that identity again right before closing. Every other worker, and any close whose `--result` is not such a file, still needs a complete history read. A worker with no saved evidence after a second `workers` stays undecided, and `workers done` and `restored` stay refused; the chat reports it instead of forcing the review.

The source chat's handoff note lists each live worker's ID, state and concrete pending use, or "no pending use", so the fresh chat has what the rule needs. The fresh-chat continuation is unchanged from 0.6.1, so a handoff started by 0.6.1 is still received; its note carries the 0.6.1 checklist, while the 0.6.2 reminders and `workers` output state the rule.

## Recover a handoff

If the plugin cannot confirm the active terminal or an empty prompt, it leaves the handoff note available for manual recovery. Find the latest `.md` and its matching `.log` and `.attempts.json` in the plugin data directory. A `.received` file names the chat that received the continuation, `.restored` that it completed the checklist, `.cancelled` means you turned the handoff off or a prompt was submitted before the continuation, and `.closed` means no note was written or the switch stopped (the reason is in `.closed`; the `.log` records each step with timestamps, including the status, Herdr turn, and prompt state seen after `/clear`). `.held.jsonl` keeps worker messages that never reached a chat. Check whether the continuation already started, then read the note in a fresh chat in the same worktree if needed. Do not retry blindly when the terminal shows a prompt or approval dialog.

## Run the tests

From the repository root:

```bash
python3 -B -m unittest discover -s plugins/codex/codex-context-handoff/tests
```

`tests/test_e2e.py` runs whole handoffs with the real hook script and a fake `hc` (`tests/fake_hc.py`) first on `PATH`, in temporary plugin data and Codex home directories; it never talks to a real Herdr core.
