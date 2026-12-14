# How AI Status works

Notes for anyone changing the code. For using the extension, see the [README](../README.md).

`src/extension.js` starts three parts, each on its own so a failure in one leaves the others running:

| Part | Code |
| --- | --- |
| Chat list | `src/sessions/`, `hooks/` |
| Allowances | `src/usage/` |
| Server buttons | `src/servers/` |

## Claude Code chats

### Hooks

`hooks/session-status.sh <state>` runs as a global Claude Code hook and writes `~/.claude/session-status/<session id>.json`. `hooks/install-status-hooks.py` adds all eleven to `~/.claude/settings.json`; running it again adds nothing, and it recognises hooks already set up by hand.

| Hook | Records |
| --- | --- |
| `SessionStart` | idle |
| `UserPromptSubmit` | working |
| `PostToolUse` (matcher `*`) | working; only rewrites the file after a "waiting" state |
| `Notification` (`permission_prompt`, `elicitation_dialog`) | waiting |
| `Stop` | done, but only when no reported background work remains |
| `SubagentStart`, `SubagentStop` | tracks subagents, so the parent isn't marked done early |
| `StopFailure` | idle, without a completion checkmark |
| `ElicitationResult`, `PermissionDenied` | working again after a wait |
| `SessionEnd` | removes the file |

- Hook data holds IDs and states only: never prompts, replies or shell commands.
- A chat only reports after it starts (or restarts) with the hooks set up.
- Claude Code has no hook for approving a tool call, so a chat stays "waiting" after you approve one until that tool finishes.
- When the hook can't name the chat's process, it keeps the one it recorded before; a record with none at all counts as running for a day after its last change.
- `PostToolUse` runs after every tool call, so it's kept cheap. The commonest case (a tool finishing while the record already says working) is answered by the shell alone, about 13 ms against 75 ms through Python. Python is used for locking and atomic writes, and looks up the chat's process with `ps` only when a chat starts, a prompt is sent, or a record has no process yet.
- The system Python runs without `-I`, because `-I` also drops macOS's shared bytecode cache and makes it recompile the standard library on every call.

### Finding chats

- Chats come from `~/.claude/projects/*/*.jsonl` whose last message is within 24 hours, with live state from the hook files on top.
- The list refreshes every second in the window in front, every 5 s in the others, and at once when a window comes forward or its tabs change.
- Activity time comes from the last message, not the file's modified time, because Claude rewrites old transcripts (on window reload, for example).
- Titles come from the last 256 KB of the transcript. A chat whose last turn is bigger (a screenshot is one long line) is read further back the first time, up to 16 MB.
- Chats with no prompt yet aren't listed.
- A "working" chat whose transcript ends in `[Request interrupted by user…]` shows as idle, because `Stop` doesn't fire on interrupts.

### "Not running"

- The hook records the Claude process's number (pid) and start time. A process with that number but a different start time (the number reused after a crash) counts as gone. Start times for every process are listed every 5 s.
- A chat that's gone has its status file, lock and seen mark removed. Working and waiting chats always show.

### Order

- Chats are grouped by repo: the git root, by its real path, so a repo opened through a link and chats started in its real folder form one group.
- The current window's repo comes first while one of its chats is still running.
- Within a repo: finished and not seen, then finished and seen (and idle), then working or waiting, then not running.
- Repos are ordered by their most urgent chat, in the same order.
- A chat moves only when it enters a different group, to the top of it. New messages, renames and switching between working and waiting don't reshuffle the list. A reload rebuilds the order from scratch.

### Recently opened repos

- Each window records its local folders, process ID and start time in the extension’s local storage. The window removes its entry on exit. Other windows discard records from crashed or replaced processes.
- Both trees keep open repos, work in progress, requests for input and visible chats expanded by default. A quiet repo without a window becomes one shortcut with an unread count. The status bar and chat picker still include all chats.
- The extension asks VS Code for recent folders on startup, on focus and when open folders change. It checks up to 50 entries for up to 12 distinct local Git repos. It shows up to six shortcuts from that list, then any remaining quiet repos with chats. If the editor lacks `_workbench.getRecentlyOpened`, the shortcuts still work for repos with chats.
- Clicking a shortcut opens the folder in a new local window. It sends no chat request and leaves unread replies alone.

### Opening a chat

- A chat in this window's repo opens through `claude-vscode.editor.open` with `programmatic: "honor-preferred-location"`, which switches the sidebar chat instead of opening an editor tab.
- A chat in another repo opens or focuses that repo's window, and leaves a request in `~/.claude/session-status-open.json`. The focused window with that folder claims it within a minute and switches its chat.
- A chat with no folder opens in the current window.

### Selected, viewing and seen

- **selected**: the last chat opened from the list, once its assistant accepts the open request. Rapid requests are handled in order, skipping superseded ones; a rejected open keeps the previous selection and reports the error.
- **viewing**: the chat matches a visible editor tab. Codex tabs are matched by thread ID. Claude tabs only expose their title, so a title must match exactly one chat in the workspace; ambiguous titles and new-chat tabs are left unmatched.
- **seen**: a finished chat in a visible tab is marked seen only while its window is focused. Opening a finished chat from the list marks it seen once. Background activity never changes the selection or marks a reply read.
- VS Code doesn't let one extension see another's sidebar, so switching chats inside Claude's or Codex's own history can't be detected. **selected** means the last chat opened from this list, not proof it's still on screen. No extension is patched and nothing is scraped from the screen.

### Ending a chat

- The × sends SIGTERM to the chat's Claude process, but only if that process still has the start time the hook recorded.
- The chat leaves the list until it has newer activity (kept in `~/.claude/session-status-hidden.json`). Its transcript is kept, so reopening it carries on where it was.
- Ending asks first only for a working chat, since its turn stops part way.
- Ending the chat open in this window first switches the panel to the next most recent chat.
- **Show Ended Chats** in the list's `…` menu brings every ended chat back.

### Completion checks

- The hook records the main turn separately from subagents. `Stop` and `SubagentStop` also report background shell jobs and other background work; a finished reply gets no checkmark while any of that remains.
- Scheduled wakeups show as idle, not finished.
- Agent events are written under a per-session lock, and finished-agent records stop an older snapshot from reviving a finished agent.
- Seen marks live in separate `.seen` files, so marking a chat seen can't overwrite an agent event.
- Leftover locks, seen marks with no status file, and temporary files are cleared once untouched for an hour (checked every 10 minutes).
- "Finished" means the assistant reported its turn ended, not that the work was done correctly.

## Codex chats

`src/sessions/codex.js` reads Codex's own files and needs no hook.

- Chats come from `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, scanning the last 7 days' folders, since a chat stays in the folder of the day it started.
- Each file's first line (`session_meta`) gives the thread ID and folder. The title is the thread's name from `~/.codex/session_index.jsonl`, or else its first prompt.
- State is the latest turn event: `task_started` is working, `task_complete` finished, `turn_aborted` idle.
- Subagents (`source.subagent.thread_spawn.parent_thread_id`) count toward their parent, including nested ones, and never get their own row. The parent stays working while any of them is. Internal agents with no parent link, such as guardian reviews, are left out.
- A turn can hold many MB of tool output, so its start is found by searching backwards the first time; after that only new bytes are read.
- Each window runs its own `codex app-server`, and chats have no process of their own. When none runs (checked every 10 s with `ps`), every Codex chat shows as not running. The one the usage indicator starts to read the allowance isn't counted.
- A turn still working that began before every running server started was cut off by its window closing, and shows idle. One cut off while an older window's server still runs can't be told from a turn at work, and keeps spinning.
- Codex doesn't save approval prompts to its files, so a Codex chat never shows "waiting".
- Clicking opens the chat through Codex's link handler, `<editor>://openai.chatgpt/local/<thread id>`; VS Code may ask once to allow it.
- Seen times are kept in `~/.claude/session-status-codex-seen.json`. The × only hides a Codex chat, until its next prompt; stopping the shared process would stop them all.

## Antigravity chats

`src/sessions/antigravity.js` reads Antigravity's local database, `~/.gemini/antigravity/conversation_summaries.db`, read-only (through `node:sqlite`, falling back to `/usr/bin/sqlite3`), and cross-checks recent or active chats' per-conversation databases (`~/.gemini/antigravity/conversations/<id>.db`) so live step status stays accurate even when `conversation_summaries.db` is reconciled or lags behind. No hook needed.

- `waiting_steps` means waiting; `CASCADE_RUN_STATUS_RUNNING`, `BUSY`, `not_fully_idle`, or pending/running steps (`status` 1 or 2) in the conversation database means working; `CASCADE_RUN_STATUS_IDLE` (or all steps completed ahead of the summary) with steps means finished (or idle if stopped).
- Subagent conversations (`parent_conversation_id`, `nesting_depth`) count toward their parent and get no row of their own.
- Each window's `agy --hub` writes the summaries, and one that is behind writes its older copy of a chat over a newer one for seconds or minutes. The newest copy seen of each chat (by `last_modified_time`, then `step_count`) is kept and an older one passed over, so a chat neither steps back nor drops off the list when its row falls back past 24 hours. The windows share those copies (the last day's) in `~/.claude/ai-status/antigravity-newest.json`, each looking at it and writing it at most every 5 s, so a window just opened, or one in the background that missed a copy, has them too.
- Both databases are read on a worker thread (`antigravity-worker.js`), since a read waits when Antigravity holds the database. The list shows the last answer until the next arrives, so a slow read never holds up the editor; a read unanswered for 30 s restarts the worker.
- When no `agy --hub` process runs (checked from the shared `ps` snapshot every 5 s), Antigravity chats show as not running.
- Clicking opens the chat through `antigravity.openConversation`. Seen times are kept in `~/.claude/session-status-antigravity-seen.json`. The × only hides the chat, until its next prompt.

## Allowances

- Every window shows the same numbers. The last answer is kept in `~/.claude/ai-status/usage-<provider>.json`; each window reads it every 30 s, and only one window at a time asks the assistant again once it's due. A lock stops two windows asking at once, and expires after a minute if its window closed mid-read. A failed read is tried again after a minute.
- Missing values never show as 0% or 100%. A failed refresh keeps the last numbers and marks them stale, as does a reset time that has passed.
- Claude shows the all-models allowance, then Fable's own when reported. Codex shows the shared allowance and adds Astra only when Codex reports a separate limit for it. Antigravity runs `agy usage --json` (without starting a background hub) and shows Gemini Models, then Argon's own when reported.

### Codex

- Uses the official Codex program's documented `account/read` and `account/rateLimits/read` requests, through a short-lived `codex app-server`. It starts no model turns, reads no chats and requests no tools. See the [Codex app-server docs](https://developers.openai.com/codex/app-server).
- The program is found in VS Code's local SDK cache, then in the newest installed Codex extension, then on PATH, or at `codexUsage.executablePath`. No shell is used to start it.

### Claude (experimental)

- Uses the Claude program bundled with Claude Code and its experimental `get_usage` request, which Anthropic says may change or be removed. If it stops working, Claude shows "unavailable" and the rest keeps working.
- The short-lived Claude process gets only that request, never a prompt. Tools, MCP servers, hooks, saved sessions and settings files are all turned off for it, as are its telemetry, error reports and auto-updates.
- The program is found in VS Code's bundled SDK, the newest installed Claude Code extension, or a local install, or at `claudeUsage.executablePath`.

The local usage cache includes the email and plan shown on hover when available. On macOS and Linux only the file owner can read newly written snapshots. The extension never reads sign-in files, tokens or browser cookies and sends no telemetry.

## Servers

- **What can be started:** every `package.json` at the repo's root or one folder down (not in `node_modules`) with a `dev`, `start` or `serve` script, run as `npm run <script>` in its folder.
- **What counts as running:** processes listening on a TCP port, plus `llama-server` and anything run with `--server` (those use UDP), whose working folder is inside the repo or whose command names the repo's path. Found with `ps` and `lsof` every 9 s (every 3 s while a server starts, 15 s while the window is in the background, and at once on a click or when the window comes forward).
- **Never counted:** VS Code, Cursor, Claude, Codex, the extension's own host, and Godot unless run with `--server`. A worktree beside the repo is a separate folder.
- **Stopping:** a server and its child processes get SIGTERM, then SIGKILL after 2.5 s. With `"stop": "interrupt"`, the server gets Ctrl+C in its terminal instead, for servers that save data on exit.
- **Two servers in one folder:** each keeps its own button, and a running server goes to the one whose `url` port it listens on.
