#!/usr/bin/env bash
# claude-ipc SessionEnd hook — mark this session's aliases offline so they stop lingering.
DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/../dist/ipc-session-end"
if [ -x "$BIN" ]; then exec "$BIN"; else exec bun run "$DIR/../src/hooks/sessionEnd.ts"; fi
