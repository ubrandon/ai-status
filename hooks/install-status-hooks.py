"""Add AI Status's hooks to Claude Code's settings without changing other settings or hooks."""
import argparse
import json
import os
from pathlib import Path
import shlex
import shutil
import tempfile
import time

# Claude Code event -> the state session-status.sh records for it.
EVENTS = {
    'SessionStart': 'idle',
    'UserPromptSubmit': 'working',
    'PostToolUse': 'working',
    'Notification': 'waiting',
    'Stop': 'done',
    'SessionEnd': 'ended',
    'SubagentStart': 'agent-start',
    'SubagentStop': 'agent-stop',
    'StopFailure': 'idle',
    # The answers that end a wait without a tool call following at once.
    'ElicitationResult': 'working',
    'PermissionDenied': 'working',
}
MATCHERS = {'PostToolUse': '*'}


def is_status_hook(command, state):
    """True for any session-status.sh hook with this state, wherever the script lives."""
    try:
        words = shlex.split(command)
    except ValueError:
        return False
    return len(words) == 2 and Path(words[0]).name == 'session-status.sh' and words[1] == state


def read(settings):
    return settings.read_bytes() if settings.exists() else None


def install(settings, script):
    before = read(settings)
    data = json.loads(before) if before else {}
    hooks = data.setdefault('hooks', {})
    added = []
    for event, state in EVENTS.items():
        entries = hooks.setdefault(event, [])
        if any(is_status_hook(hook.get('command', ''), state) for entry in entries for hook in entry.get('hooks', [])):
            continue
        entry = {'hooks': [{'type': 'command', 'command': f'{shlex.quote(str(script))} {state}'}]}
        if event in MATCHERS:
            entry = {'matcher': MATCHERS[event], **entry}
        entries.append(entry)
        added.append(event)
    if not added:
        return []
    if read(settings) != before:
        raise RuntimeError('Settings changed during preparation; run the installer again.')
    settings.parent.mkdir(parents=True, exist_ok=True)
    if before is not None:
        backup = settings.with_name(f'{settings.name}.ai-status-{time.time_ns()}.bak')
        shutil.copy2(settings, backup)
    tmp_name = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', dir=settings.parent, prefix='.ai-status-', delete=False) as output:
            tmp_name = output.name
            json.dump(data, output, indent=2)
            output.write('\n')
        os.chmod(tmp_name, settings.stat().st_mode & 0o777 if before is not None else 0o644)
        os.replace(tmp_name, settings)
    except Exception:
        if tmp_name:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
        raise
    return added


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--settings', type=Path, default=Path.home() / '.claude/settings.json')
    args = parser.parse_args()
    added = install(args.settings, Path(__file__).resolve().with_name('session-status.sh'))
    print('Added hooks: ' + ', '.join(added) + '. Restart Claude Code chats to pick them up.' if added else 'Hooks already installed.')
