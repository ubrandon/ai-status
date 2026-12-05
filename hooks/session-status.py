"""Record main and background lifecycles atomically, without storing prompt content.

Runs after every tool call, so it imports only what each call needs: finding the chat's
process (subprocess, ps) happens only when a chat starts or a prompt is sent.
"""
import fcntl
import json
import os
import re
import sys
import time

TERMINAL = {'completed', 'done', 'failed', 'killed', 'cancelled', 'canceled', 'stopped'}
SHELL = re.compile(r'-?(?:ba|z|da|k|fi|tc|c)?sh')
# The chat's process changes only when a chat starts or resumes; a prompt re-checks it cheaply.
FIND_PROCESS_ON = ('SessionStart', 'UserPromptSubmit')
# Recorded when the chat's process can't be named, so every later tool call doesn't look again.
NO_PROCESS = {'pid': 0, 'pidStart': '', 'pidName': ''}
# How long a stopped agent is remembered, in seconds: long enough for a stop hook's older snapshot to arrive.
ENDED_KEPT = 600


def parent_process():
    """The first ancestor that isn't a shell, with its start time and name, so a reader can
    tell it from a later process given the same number. None when there is none to name (the
    chat's process has gone, or ps failed): a shell or launchd is never recorded as the chat."""
    import subprocess
    pid = int(sys.argv[2]) if len(sys.argv) > 2 else os.getppid()
    env = dict(os.environ, LC_ALL='C')
    while pid > 1:
        try:
            fields = subprocess.check_output(['ps', '-o', 'ppid=,lstart=,comm=', '-p', str(pid)],
                                             text=True, stderr=subprocess.DEVNULL, env=env).split()
        except (OSError, subprocess.SubprocessError):
            return None
        if len(fields) < 7:
            return None
        name = os.path.basename(' '.join(fields[6:]))
        if not SHELL.fullmatch(name):
            return {'pid': pid, 'pidStart': ' '.join(fields[1:6]), 'pidName': name}
        pid = int(fields[0])
    return None


def needs_process(record, data):
    return data.get('hook_event_name') in FIND_PROCESS_ON or 'pidStart' not in record


def reduce(record, data, requested, now, proc=None):
    event = data.get('hook_event_name', '')
    agent = data.get('agent_id')
    if requested == 'waiting' and data.get('notification_type', '') not in ('permission_prompt', 'elicitation_dialog', ''):
        return record
    if event == 'SubagentStop' and not record:
        return record
    if event == 'SessionStart' and data.get('source') != 'compact':
        record = {}
    record = dict(record)
    main = record.get('mainState', record.get('state', 'working'))
    agents = dict(record.get('agents', {}))
    ended_agents = dict(record.get('endedAgents', {}))
    background = dict(record.get('background', {}))
    scheduled = record.get('scheduled', 0)
    if isinstance(data.get('background_tasks'), list):
        background = {str(task['id']): {'type': task.get('type', ''), 'status': task.get('status', '')}
                      for task in data['background_tasks'] if isinstance(task, dict) and task.get('id')
                      and task.get('status') not in TERMINAL}
        if event == 'Stop':
            # A main turn cannot finish while a foreground call is running;
            # its registry snapshot reconciles any missed background stop hooks.
            agents = {key: value for key, value in agents.items() if key in background}
    if isinstance(data.get('session_crons'), list):
        scheduled = len(data['session_crons'])
    if event == 'SubagentStart':
        if agent:
            agents[agent] = now
            ended_agents.pop(agent, None)
    elif event == 'SubagentStop':
        agents.pop(agent, None)
        background.pop(agent, None)
        if agent:
            ended_agents[agent] = now
    elif agent and event in ('PostToolUse', 'PostToolUseFailure'):
        agents[agent] = now
        ended_agents.pop(agent, None)
    elif event == 'SessionStart' and data.get('source') == 'compact':
        pass
    elif requested in ('working', 'waiting', 'idle', 'done'):
        main = requested
    # Concurrent stop hooks can carry snapshots taken before the other's stop.
    background = {key: value for key, value in background.items() if key not in ended_agents}
    active_agents = set(agents) | {key for key, value in background.items() if value['type'] in ('subagent', 'teammate')}
    active = set(agents) | set(background)
    state = 'waiting' if main == 'waiting' else 'working' if active else 'idle' if main == 'done' and scheduled else main
    completed = record.get('completedAt', 0)
    if state == 'done' and record.get('state') != 'done':
        completed = now * 1000
    # Agents whose stop is older than any snapshot still in flight no longer need remembering.
    ended_agents = {key: value for key, value in ended_agents.items() if now - value < ENDED_KEPT}
    # A subagent's hook keeps the process its chat already recorded, and so does a look that found none.
    if record.get('pid', 0) > 1 and (proc is None or agent):
        proc = {'pid': record['pid'], 'pidStart': record.get('pidStart', ''), 'pidName': record.get('pidName', '')}
    result = {**record, 'id': data['session_id'], 'state': state, 'mainState': main,
              'cwd': data.get('cwd', record.get('cwd', '')),
              'transcript': data.get('transcript_path', record.get('transcript', '')),
              **(proc or ({} if 'pidStart' in record else NO_PROCESS)),
              'agents': agents, 'endedAgents': ended_agents, 'background': background,
              'activeAgents': len(active_agents), 'backgroundCount': len(active),
              'scheduled': scheduled, 'completedAt': completed}
    if result != record:
        result['at'] = now
    return result


def main():
    data = json.load(sys.stdin)
    session = data.get('session_id', '')
    if not isinstance(session, str) or not re.fullmatch(r'[\w-]+', session):
        return
    requested = sys.argv[1]
    directory = os.path.join(os.path.expanduser('~'), '.claude', 'session-status')
    os.makedirs(directory, exist_ok=True)
    file = os.path.join(directory, f'{session}.json')
    # Main and subagent hooks can arrive concurrently. Lock the read/modify/write.
    # The lock file stays: removing it while another hook waits on it would split the lock.
    # The extension clears it once the chat's process has gone.
    with open(os.path.join(directory, f'{session}.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if requested == 'ended':
            for name in (file, os.path.join(directory, f'{session}.seen')):
                try:
                    os.unlink(name)
                except FileNotFoundError:
                    pass
            return
        try:
            with open(file) as existing:
                record = json.load(existing)
        except (FileNotFoundError, ValueError):
            record = {}
        proc = parent_process() if needs_process(record, data) else None
        result = reduce(record, data, requested, time.time(), proc)
        if not result or result == record:
            return
        temporary = os.path.join(directory, f'{session}.{os.getpid()}.tmp')
        with open(temporary, 'w') as output:
            json.dump(result, output, separators=(',', ':'))
        os.replace(temporary, file)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Reporting failures must never block a prompt or change agent output.
        pass
