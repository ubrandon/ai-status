# AI Status

A VS Code extension that shows, in the status bar and sidebar:

- **Sessions**: every open Claude Code, Codex and Antigravity chat and whether it's working, needs input or has finished, across all your VS Code windows.
- **Usage**: how much of your Claude, Codex and Antigravity subscription allowance is left, and when it resets.
- **Servers**: buttons to start, stop and open the current repo's dev servers, and to launch a Godot game.

Made by Brandon Unglaub ([@ethrenity](https://x.com/ethrenity)). Not an Anthropic, OpenAI or Google product.

> Shared as-is, with no support. Fork it if you'd like to change something.

![AI Status in VS Code: the list of chats on the left, the chat itself on the right, counts and allowances in the status bar](docs/layout-explained.png)

## Requirements

- macOS (Linux may mostly work; Windows doesn't)
- VS Code 1.100 or newer, with the Claude Code extension installed
- Python 3, for the Claude Code hooks
- Optional: the Codex extension or CLI, and Antigravity

## Install

1. Download the latest `.vsix` from the [Releases page](https://github.com/ubrandon/ai-status/releases/latest). In VS Code, open the Extensions view, click the `…` menu, choose **Install from VSIX…** and pick the file.
2. Clone this repo somewhere it can stay, and run the hook installer from it. It adds the hooks to `~/.claude/settings.json`, keeps your other settings and hooks, and saves a backup first:

   ```sh
   git clone https://github.com/ubrandon/ai-status ~/ai-status
   python3 ~/ai-status/hooks/install-status-hooks.py
   ```

3. Reload VS Code and restart any open Claude Code chats so they pick up the hooks. Codex and Antigravity chats need no setup.

To build the `.vsix` yourself instead: `npm install`, then `npm run package`. `npm test` runs the tests.

## Set up the layout

The layout that works best: the list of every chat on the left, the chat you're in on the right, your code in the middle.

![VS Code with AI Status's Chats list in the left sidebar, code in the middle, and the Claude Code, Codex and Antigravity chat tabs in the right sidebar](docs/layout.png)

1. **Show the right sidebar**, if it's hidden: View → Appearance → Secondary Side Bar (`⌥⌘B`).
2. **Put the chats themselves on the right.** Claude Code opens there already. If Codex or Antigravity open somewhere else, drag their tab into the right sidebar, next to Claude Code.
3. **Move the list to the left.** AI Status's **Chats** tab (two speech bubbles) appears in the right sidebar after installing. Drag that icon onto the Activity Bar on the far left. If you lose it, View → Open View… → **Chats** brings it back.

Now clicking a chat in the list opens it on the right. A chat in another repo opens that repo's window first.

The counts and allowances show in the status bar along the bottom with no setup. Claude Code's own panel also gets a **Sessions** list with the same chats, if you'd rather keep everything on one side.

## Code layout

`src/sessions/` and `hooks/` are the chat list, `src/usage/` the allowances and `src/servers/` the server buttons. `src/extension.js` starts all three; a failure in one leaves the others running.

## Sessions

Shows every open Claude Code session (in any VS Code window or terminal) and whether it is working, needs input, or finished, in the status bar and a "Sessions" list stacked inside the Claude Code panel in the secondary sidebar. Both lists, the one in Claude Code's panel and the "Chats" tab in the secondary sidebar beside Claude Code and Codex, show Claude and Codex chats together, each icon its state, large (a spinning orange arc working, a yellow bell needs input, a green tick finished, a ticked circle once seen, a grey ring idle, a small dot not running), with a small mark on its corner for which assistant it is (Claude's orange burst, Codex's round rosette after OpenAI's knot, or Antigravity's arch) (`src/sessions/icons.js`, drawn into the extension's storage at start-up; see [Codex chats](#codex-chats)); the status bar counts each kind separately, e.g. `Claude ⟳ 2   Codex ⟳ 3 ✓ 1`.

### How it works

`hooks/session-status.sh` runs as a global Claude Code hook and writes `~/.claude/session-status/<session id>.json`:

| Hook | State |
| --- | --- |
| `SessionStart` | idle |
| `UserPromptSubmit`, `PostToolUse` | working (`PostToolUse` only rewrites after a "waiting" state) |
| `Notification` (`permission_prompt` / `elicitation_dialog`) | waiting |
| `Stop` | done only when no reported background work remains |
| `SubagentStart`, `SubagentStop` | track children without completing the parent early |
| `StopFailure` | idle, without a completion checkmark |
| `SessionEnd` | file removed |

The extension lists chats from `~/.claude/projects/*/*.jsonl` whose last message is within 24 hours, and layers live state from those status files on top. It looks every second in the window in front and every 5 s in the others, and at once when a window comes forward or its tabs change. Chats without a live Claude process show as "not running": the hook records the process's start time beside its number, and a process with that number but another start time (the number reused after a crash) counts as gone, judged by a list of every process's start time taken every 5 s; its status file, lock and seen mark are removed with it; working and waiting chats always show. Activity time comes from the last message, not file mtime, because Claude rewrites old transcripts (e.g. on window reload). Sessions are grouped by repo (git root, by its real path, so a repo opened through a link and chats started in its real folder are one group), with the current window's folders first while one of their chats is still running; a window whose chats have all closed sorts like any other repo. Within each repo the order is **finished and unseen first, completed and seen (plus idle chats) next, working or waiting for input after them, and chats no longer running last**; repos are ordered by their most urgent chat (a finish not yet seen, then working or waiting, then finished and seen or idle, then closed), so a repo at work sits above one whose chats are only finished, and a repo whose chats have all closed sits below every repo with one still running. A chat moves only when it enters a different progress group, to the top of that group. Message times, renames, transcript growth, repeat completion events, and switching between working and waiting do not reshuffle it. Positions are kept for the window session; a reload rebuilds each group from its initial timestamps. A "working" session whose transcript ends in `[Request interrupted by user…]` shows as idle, because `Stop` does not fire on interrupts. Clicking a session opens it through `claude-vscode.editor.open` with `programmatic: "honor-preferred-location"` (so it switches the sidebar chat instead of opening an editor tab), or opens/focuses a window for its repo root and leaves a request in `~/.claude/session-status-open.json` that the focused window with that folder claims within a minute and switches its chat to. Empty idle chats (no prompt yet) are not listed. Titles come from the last 256 KB of the transcript; a chat whose last turn is bigger than that (a screenshot is one long line) is read further back the first time, up to 16 MB, and keeps its title and last message time as it grows. A chat with no folder opens in the current window. Selection belongs to this window and follows accepted open requests and recognized editor-tab changes, never hook timestamps or background chat activity. See **Selection and visibility** below. Hovering a session shows a × that ends it: its Claude process (the pid the hook records) is sent SIGTERM if it still runs and still has the start time the hook recorded (otherwise it's another program given that number, and is left alone), and the chat leaves the list until it has newer activity (stored in `~/.claude/session-status-hidden.json`). Its transcript is kept, so opening it again (Claude's past conversations, or the list once it's back) carries on where it was. Ending asks first only for a chat that's working, as its turn stops part way. Ending the chat open in this window first switches it to the window's next most recent chat, so the panel never shows a chat whose process just stopped. Each chat shows its transcript's size beside its time, marked 🔸 from 20 MB and 🔺 from 100 MB; Claude loads the whole file, images included, so big chats are slow to switch to. "Show Ended Chats" in the view's … menu brings every ended chat back into the list.

### Selection and visibility

- A chat opened from either AI Status list becomes **selected** after its provider accepts the open request. Rapid requests are handled in order, with superseded requests skipped; a rejected or cancelled open keeps the previous selection and reports the error. Selecting another repo opens it in its own window without marking the chat read in the originating window.
- **viewing** means the chat matches a visible editor tab. Switching or closing editor tabs updates the list immediately, without a new prompt. Codex custom editors are matched by thread ID. Claude webviews expose only their title; full or shortened titles must identify exactly one chat in this workspace. Ambiguous titles and generic new-chat tabs are left unmatched.
- Finished chats in verified visible tabs are marked seen only while the window is focused. Accepting an explicit list-open request marks an already-finished chat seen once; it does not automatically consume future completion badges in a sidebar. Background activity cannot steal selection or mark a reply read.
- VS Code does not expose another extension's sidebar webview or its current conversation to AI Status, and the installed Claude and Codex extensions do not export that state. Switching history inside those sidebars cannot be detected reliably: **selected** means the last chat opened from this list, not proof that it is still visible. A reload starts without an assumed sidebar selection. No provider extensions are patched and no screen or conversation-content scraping is used.

### Codex chats

`src/sessions/codex.js` reads Codex's own rollouts, `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (the last 7 days' folders, as a rollout stays in the folder of the day it started), and needs no hook:

- Each rollout's first line (`session_meta`) gives the thread id and folder. Linked subagent rollouts (`source.subagent.thread_spawn.parent_thread_id`) contribute to their parent's status, including nested agents, but never get their own list row. Internal agents without a parent link, such as guardian reviews, cannot be assigned to a chat and are left out.
- The title is the thread's name from `~/.codex/session_index.jsonl`, else its first prompt.
- The main state is the latest turn event: `task_started` working, `task_complete` finished, `turn_aborted` idle. A main completion stays working while any linked descendant is still working or has not yet reported its first turn state. The completion timestamp includes the last descendant to finish, so seeing the parent earlier does not consume the final completion badge. Quiet children within the seven-day scan window remain tracked even without new output for a day. A turn can run for many MB of tool output, so on the first read its start is found by searching the raw bytes backwards; after that only what was appended is read, so a 77 MB chat costs nothing per poll.
- Codex's threads share one `codex app-server` process, so there is no pid per chat: when no app-server runs (checked every 10 s with `pgrep`), every Codex chat shows "not running".
- Codex doesn't save approval prompts or questions to the rollout, so a Codex chat never shows "needs input".

Clicking one opens it in Codex's sidebar through its URI handler, `vscode://openai.chatgpt/local/<thread id>` (VS Code may ask once whether to let AI Status open Codex's links); a chat from another repo goes through the same open request as a Claude chat. Seen times are kept in `~/.claude/session-status-codex-seen.json`. The × only takes a Codex chat off the list; it never stops it, as stopping the shared process would stop every Codex chat.

### Antigravity chats

`src/sessions/antigravity.js` reads Antigravity's local summary database, `~/.gemini/antigravity/conversation_summaries.db` (read-only, WAL-aware via `node:sqlite` with `/usr/bin/sqlite3` fallback), and needs no hook:

- Subagent conversations (`parent_conversation_id` / `nesting_depth`) roll up into their parent's active count, waiting state, and completion time without getting their own list row.
- `waiting_steps` in each conversation's summary marks it as needing input; `CASCADE_RUN_STATUS_RUNNING` / `BUSY` / `not_fully_idle` marks it working; `CASCADE_RUN_STATUS_IDLE` with steps marks it finished (or idle if killed).
- When no `agy --hub` process is running (checked every 10 s with `pgrep`), Antigravity chats show as "not running".
- Clicking an Antigravity chat opens it via `antigravity.openConversation`; chats from other repos use the same cross-window open request. Seen times are kept in `~/.claude/session-status-antigravity-seen.json`, and × hides the chat without stopping the shared hub process.

### Completion checks

Claude's hook records the main turn separately from active subagents. The Stop and SubagentStop `background_tasks` snapshots also cover reported shell jobs and other background work. A completed main reply gets no checkmark while that work remains. Scheduled session wakeups show idle, not completed. Agent events are written under a per-session lock; completed-agent records prevent older concurrent snapshots from reviving an already-finished agent. Read receipts live in separate `.seen` files so marking a chat seen cannot overwrite an agent event. Ending a chat removes its `.seen` file; a lock or seen mark with no status file beside it, and any temporary file, is cleared once untouched for an hour (checked every 10 minutes).

This is provider-reported lifecycle completion, not a judgment of whether the requested work was done correctly. Work that never reports a lifecycle event, missing old Codex rollouts, and provider failures cannot be verified. Claude needs the extra hooks below; existing chats learn new hook configuration after a reload/restart. A background task's completion is reconciled on the next lifecycle snapshot or resumed main turn. Hook data stores IDs and states, not prompts, replies, or shell-command text.

### Hooks

`python3 hooks/install-status-hooks.py` adds these to `~/.claude/settings.json`, each running `<repo>/hooks/session-status.sh <state>`. Running it again adds nothing, and it recognises hooks already set up by hand:

```json
"SessionStart": idle, "UserPromptSubmit": working, "PostToolUse" (matcher "*"): working,
"Notification": waiting, "Stop": done, "SessionEnd": ended,
"SubagentStart": agent-start, "SubagentStop": agent-stop, "StopFailure": idle
```

The wrapper uses Python 3 for locking and atomic writes. It runs after every tool call, so it keeps that cheap: the commonest call (the main chat's tool finishing while its record already says it's working) is answered by the shell alone, about 13 ms against 75 ms through Python, and Python looks up the chat's process (with `ps`) only when a chat starts, a prompt is sent, or a record has none yet. The system Python is run plainly: `-I` would also drop macOS's shared bytecode cache folder and make it recompile the standard library on every call. Sessions only report after they start (or restart) with the hooks configured.

## Usage

Keeps your Codex and Claude subscription allowances in the status bar.

Hover to see the signed-in account, all reported allowance windows, reset times, and the last successful refresh. Click to refresh. Automatic refresh runs every five minutes and can be changed in Settings under AI Account Usage. Every VS Code window shows the same answer: the last one is kept in `~/.claude/ai-status/usage-<claude|codex>.json`, each window looks at it every 30 s, and only one window at a time starts Claude or Codex to read again once it's due (a lock beside it, which expires after a minute if its window closed mid-read; a failed read is tried again after a minute). A newly opened window shows the last answer at once. A click always reads again.

Claude shows the overall all-models allowance, then Fable's own allowance when reported. Codex shows the separate Astra allowance when reported; otherwise it is labeled “shared” and shows the main account allowance. Antigravity shows the Gemini Models allowance, then Argon's own allowance when reported (and lists all reported groups, including Claude/GPT, in the tooltip). Each shows what is left in every reported window, shortest first, with when it resets: a time for a reset within a day, otherwise the weekday, e.g. `Claude 95%(9pm) 79%(Sat) · Fable 100%(Sat)`. All buckets, including shared limits that can also restrict usage, appear in the tooltip. Missing values never become zero or 100%. Failed refreshes retain the last result and label it stale. A passed reset timestamp is also marked stale until refreshed.

### Connection and privacy

Uses the official Codex executable's documented `account/read` and `account/rateLimits/read` methods through a short-lived local `codex app-server` process. It starts no model turns, reads no conversation history, and requests no tools. Codex manages authentication and contacts OpenAI to obtain account limits. Codex may refresh its own authentication or write its normal runtime files.

The extension does not read credential files, collect browser cookies, persist account data, or send telemetry. Account identity and usage stay in memory. The local Codex account can differ from the account selected in VS Code Chat; check the email in the tooltip against your Chat account.

Executable discovery checks VS Code's local SDK cache, then the Codex executable bundled in the newest installed ChatGPT (Codex) extension, then PATH. You can choose an absolute executable path in the machine-scoped `codexUsage.executablePath` setting. Only select a trusted official Codex executable. No shell is used to launch it. Remote workspaces use the local UI extension host and local account.

### Claude connection (experimental)

Claude uses the bundled Claude Agent SDK executable and its experimental `get_usage` control request, the same request behind `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()`. Anthropic explicitly warns this interface may change or be removed. If unsupported, the Claude indicator reports unavailable and Codex continues working.

The short-lived Claude process receives only initialization and usage control requests, never user prompts. It disables tools, MCP servers, hooks, remote-control startup, session persistence, and user/project/local settings loading. Claude itself handles subscription authentication and usage requests; the extension never reads sign-in tokens or browser cookies. Normal provider authentication/runtime activity can still occur. Claude telemetry, error reporting, and automatic updates are disabled individually. The broad nonessential-traffic switch is not forced, because it can prevent usage retrieval.

Set `claudeUsage.executablePath` for a custom official executable. Otherwise the extension discovers VS Code’s bundled SDK, the Claude executable bundled in the newest installed Claude Code extension, or a local Claude installation. `claudeUsage.refreshSeconds` controls the separate refresh interval. Your local Claude account may differ from the one selected in Chat. Hover to verify the account when its email is available.

Provider access is separated, so a failure in one connection does not interrupt the other.

[Official Codex protocol documentation](https://developers.openai.com/codex/app-server)

## Servers

Buttons for the repo open in the window, beside the sessions item:

| Button | Shows | Click |
| --- | --- | --- |
| `Servers` | always, if the repo has a server to start or one is running | something running: stops every server running from the repo; nothing running: starts the repo's servers |
| one per server, e.g. `site :8787` | each server the repo can start | running: opens its URL in VS Code's integrated browser (`aiStatus.servers.openIn`: `external` for the system browser); stopped: starts it in a terminal named after it (with `modes`, first asks which, the last one used first) |
| `Game` | Godot projects (`project.godot`) | launches it in Godot, or the config's `app` (`open -n -a Godot.app --args --path <repo> <args>`); with `modes`, first asks which (the last one used is first, so Enter repeats it) |

**What can be started:** every `package.json` (at the repo's root or one folder down, not `node_modules`) with a `dev`, `start` or `serve` script, as `npm run <script>` in that folder.

**What counts as running:** found every 9 seconds (every 3 while a server is starting, 15 while the window is in the background, and at once on a click or when the window comes forward) with `ps` and `lsof`: processes listening on a TCP port, plus `llama-server` and anything run with `--server` (those listen on UDP), whose working folder is inside the repo or whose command names the repo's path. A server's child processes are stopped with it (SIGTERM, then SIGKILL after 2.5 s). Never counted: VS Code, Cursor, Claude, Codex, the extension's own host, and Godot unless it runs with `--server` (the editor and the game hold ports too). A worktree beside the repo is a separate folder and isn't counted.

**Per repo:** `.vscode/ai-status.json` in the repo can set the game's arguments, list the servers itself, or hide the game button:

```json
{
  "game": {
    "args": ["--", "--seed=12345"], "name": "Game", "app": "/Applications/Godot.app",
    "modes": [{ "name": "Start screen", "args": ["--start"] }, { "name": "Sandbox", "args": ["--survival=off"], "detail": "shown under the name" }]
  },
  "servers": [
    { "name": "site", "cwd": "site", "command": "npm run dev", "url": "http://localhost:8787" },
    { "name": "app", "stop": "interrupt", "modes": [
      { "name": "Dev", "command": "npm run dev:development", "url": "http://localhost:5173", "detail": "shown under the name" },
      { "name": "Staging", "command": "npm run dev:staging" }
    ] }
  ]
}
```

`app` is the engine the game runs in, a path from the repo's folder when not absolute (e.g. `"../engine/bin/Engine.app"`); without it the button uses `Godot.app` in /Applications. Each mode's `args` go after the game's own `args`; `detail` replaces the command line under its name in the list. `"game": false` hides the game button; `servers`, when given, replaces the detected ones. A server's `modes` are the commands to pick between each time it starts (the last one used first, so Enter repeats it); a mode's `url` replaces the server's while it runs (an address without `http://` gets it, and one with no port shows its scheme's: 80, or 443 for `https`). Two servers may share a folder: each keeps its own button, and a running server goes to the one whose `url` port it listens on. `"stop": "interrupt"` stops that server with Ctrl+C in its terminal instead of signals, for a server whose own shutdown must finish (saving data on exit); anything not running in that terminal (started elsewhere, or left behind after its command ended) gets signals like the rest.
