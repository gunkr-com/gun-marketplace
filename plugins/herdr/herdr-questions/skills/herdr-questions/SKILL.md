---
name: herdr-questions
description: Install, update, check or remove herdr-questions, a Herdr app badge and dialog for the questions Codex sessions ask without stopping (request_user_input_async), answered straight into the session that asked. Use when the person asks to set up, update, check, troubleshoot or uninstall herdr-questions, or wants to see and answer open Codex questions from the Herdr window.
---

# herdr-questions

The plugin root is `<directory containing this SKILL.md>/../..`. It holds `install.mjs`, `uninstall.mjs`, `status.mjs`, the collector (`bin/`, `lib/`) and the two mods. Run them with Node.js 22 or newer from any folder; below, `<root>` is the plugin root's absolute path. macOS, Linux and Windows are supported. Windows uses its built-in Restart Manager and Windows PowerShell.

Nothing installs on its own: run the installer when the person asks to install or update herdr-questions. That request is the approval. In one short message, say what it changes (below), then run it. Ask only when something outside that scope is needed, such as choosing a layout.

## What the installer changes

- Copies the collector to `<Herdr home>/questions` (owner-only POSIX permissions or inherited Windows ACLs) and the mods `herdr-questions-badge` and `herdr-questions-detail` to `<Herdr home>/mods`. The Herdr home is `$HERDR_APP_HOME`, or `~/.config/herdr-app`.
- In one personal layout, wraps the block with id `tabs` in a row of the same height and puts a 176-pixel `questions` block (the badge) on its right. Nothing else in the layout changes. A backup goes to `<Herdr home>/questions/backups/`, and what was changed is recorded in `<Herdr home>/questions/install.json`.
- Herdr's own layouts (`main`, `terminals`, `win98`) are replaced on every start, so they are never edited.
- It never switches layouts and never changes focus, spaces, tabs or panes. Herdr reloads an edited layout file in place.

## Install or update

```sh
node <root>/install.mjs [--language en|ko]          # the selected layout, if it is a personal one
node <root>/install.mjs --layout <name>              # that personal layout
node <root>/install.mjs --no-layout                  # collector and mods only
```

- The same command updates in place and keeps the question store. `--language` is saved; an update without it keeps the saved one.
- If the selected layout is one of Herdr's own, only the mods are installed and the output says how to go on. Do not switch or clone layouts unless the person asks.
- Connected Herdr machines are queried through their installed collectors. Install the collector on a remote machine if needed when the person asks to include it. Node.js must be on that machine's PATH. Version 0.1.0 or 0.1.1 works on a remote host without additional configured machines; otherwise use 0.1.2 or newer.

## Check

```sh
node <root>/status.mjs [--json]
```

It reports what is installed, which layouts show the badge, the open question count, and Herdr errors for the two mods. It exits 1 when the mods are not installed.

## Remove

```sh
node <root>/uninstall.mjs [--keep-state]
```

It restores the tab bar in the layouts the installer changed, then removes the mods and `<Herdr home>/questions` (with the question store unless `--keep-state`). If another layout still shows the badge, it keeps the mods and says which layout to fix.

## Answering questions

The person answers from the dialog. Do not answer Codex questions on the person's behalf through the collector (`bin/herdr-questions.mjs answer`) unless they ask for that specific answer to be sent. Never use `hc send --force` to get around a refusal: the refusals protect a draft the person is typing and the wrong conversation.
