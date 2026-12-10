#!/usr/bin/env bash
# claude-ipc PostToolUse hook — show mail that arrived during a long turn.
# Prefers the compiled binary (fast cold start); falls back to bun. Never blocks.
DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/../dist/ipc-post-tool"
if [ -x "$BIN" ]; then exec "$BIN"; else exec bun run "$DIR/../src/hooks/postToolUse.ts"; fi
