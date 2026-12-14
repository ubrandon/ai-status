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

## The chat list

| Icon | Means |
| --- | --- |
| Spinning orange arc | Working |
| Yellow bell | Waiting for your OK (Claude Code and Antigravity; Codex doesn't report this) |
| Green tick | Finished, and you haven't looked yet |
| Ticked circle | Finished, and you've seen it |
| Grey ring | Idle |
| Small dot | Not running any more |

The small mark on each icon's corner shows which assistant it is: an orange burst for Claude Code, a grey rosette for Codex, a blue arch for Antigravity.

- **Order:** chats are grouped by repo, with this window's repo first. Within a repo, finished chats you haven't seen come first, and chats that stopped running come last.
- **Other windows** show their chats while the repo is open. **Background** means work is running or waiting for input outside an open repo window.
- **Recently opened** sits below the chats. Click a closed repo to open it in a new window. The row shows any unread count without listing the chats. To pick a particular chat directly, click the chat counts in the status bar.
- **Open a chat:** click it. A chat from another repo opens that repo's window.
- **viewing** means the chat is open in this window. **selected** means it's the last one you opened from the list.
- **Size:** each chat shows how long ago it was active and how big it is. 🔸 marks 20 MB and up, 🔺 100 MB and up. Big chats are slow to open.
- **End a chat:** hover and click ×. For Claude Code this stops the chat; its history is kept, so you can pick it back up. For Codex and Antigravity it only hides the chat until you next prompt it. **Show Ended Chats** in the list's `…` menu brings them back.
- The list shows chats active in the last day.

## The status bar

- **Chat counts**, per assistant: `Claude ⟳ 2   Codex ⟳ 3 ✓ 1` (working, waiting, finished and not seen). It turns yellow when a chat is waiting for you.
- **Allowances:** what's left of each usage window and when it resets, shortest window first, e.g. `Claude 95%(9pm) 79%(Sat)`. Hover for details and the signed-in account; click to refresh. It refreshes every five minutes on its own. Codex shows the shared allowance. Astra appears beside it only if Codex reports a separate limit.
- **Servers:** buttons for the repo open in the window.

  | Button | Click |
  | --- | --- |
  | `Servers` | Starts the repo's servers, or stops them all if any are running |
  | `site :8787` (one per server) | Opens it in VS Code's browser if running, or starts it in a terminal |
  | `Game` (Godot projects) | Launches the game |

  Servers are found automatically: any `package.json` with a `dev`, `start` or `serve` script, at the repo's root or one folder down.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `claudeUsage.refreshSeconds` | 300 | How often Claude's allowance refreshes (also `codexUsage.…` and `antigravityUsage.…`) |
| `claudeUsage.executablePath` | found automatically | Path to the Claude program, if it isn't found (also `codexUsage.…` and `antigravityUsage.…`) |
| `aiStatus.servers.openIn` | `vscode` | Open servers in VS Code's browser, or `external` for your normal browser |

### Per-repo servers and game

Add `.vscode/ai-status.json` to a repo to list its servers yourself, or to set how its game launches:

```json
{
  "servers": [
    { "name": "site", "cwd": "site", "command": "npm run dev", "url": "http://localhost:8787" },
    { "name": "app", "modes": [
      { "name": "Dev", "command": "npm run dev", "url": "http://localhost:5173" },
      { "name": "Staging", "command": "npm run dev:staging" }
    ] }
  ],
  "game": { "app": "/Applications/Godot.app", "args": ["--", "--seed=12345"] }
}
```

- `servers` replaces the ones found automatically. A server with `modes` asks which to run each time, with the last one used first.
- `"stop": "interrupt"` on a server stops it with Ctrl+C instead of killing it, for servers that save data on exit.
- `game.app` is the engine to run the game in (Godot by default). `game.modes` works like a server's. `"game": false` hides the button.

## Privacy

- The hooks save only chat IDs and states, never what you or the assistant wrote.
- Chats are read from files already on your Mac. AI Status checks VS Code’s recent folders and shares open folder paths between your local windows. These stay on your Mac.
- Allowances come from the official Claude, Codex and Antigravity programs. AI Status saves the latest reading, including the email and plan shown on hover, locally so your windows can share it. The extension never reads your sign-in files, tokens or cookies.
- Claude's allowance uses an experimental interface that Anthropic may change. If it breaks, it shows "unavailable" and everything else keeps working.
- No telemetry.

## How it works

See [docs/how-it-works.md](docs/how-it-works.md) for the details, for anyone changing the code.
