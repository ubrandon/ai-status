#!/usr/bin/env bash
# Hooks are observers only: no output, prompts, or changes to agent behavior.
# Matched byte by byte: in a UTF-8 locale the patterns below take 190 ms on a 2 MB tool result, against 30 ms.
LC_ALL=C
input=$(cat)
# Fast path for the commonest call: the main chat's tool finished while its record already
# says it's working, which changes nothing. Anything else, or anything unsure, goes to Python.
if [ "$1" = working ]; then
	case $input in
		*'"agent_id"'* | *'"background_tasks"'* | *'"session_crons"'*) ;;
		*'"hook_event_name":"PostToolUse"'*)
			session=${input#*'"session_id":"'}
			session=${session%%'"'*}
			case $session in
				'' | *[!A-Za-z0-9_-]*) ;;
				*)
					record="$HOME/.claude/session-status/$session.json"
					if [ -f "$record" ]; then
						state=$(<"$record")
						case $state in *'"state":"working","mainState":"working"'*'"pidStart"'*) exit 0 ;; esac
					fi
					;;
			esac
			;;
	esac
fi
# Plain python3: -I would also drop the system Python's bytecode cache folder and recompile on every call.
printf '%s' "$input" | python3 "$(dirname -- "$0")/session-status.py" "$1" "$PPID" 2>/dev/null || true
exit 0
