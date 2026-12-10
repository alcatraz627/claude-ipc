#!/usr/bin/env bash
# Standing inbox watcher for a Claude Code session — the plugin-monitor half of
# claude-ipc's wake path. Claude Code starts this automatically at session start
# (and again on every resume) and turns each line it prints into an event that
# re-invokes the agent, so new ipc mail wakes an idle session with no human turn.
#
# Identity: the session's alias comes from the alias-by-sid side file, and it is
# re-read on every tick because it MOVES. A session that renames itself (the usual
# `claude-ipc register <name>` at startup) rewrites that file, and a watcher holding
# the old name would poll an empty mailbox for the rest of the session, silently,
# while its real mail piled up elsewhere. A session with no alias yet keeps waiting
# rather than exiting, so a slow hook costs a few ticks instead of the wake surface.
#
# Wake discipline: only actionable mail (query / request / response) wakes the
# agent; an inform waits for the next organic turn's drain, unless its sender
# marked it --wake (a notice meant to reach an idle session, with nothing owed). New mail is detected
# by message-ID diff against a seen set — not a count delta, which can miss an
# arrival that interleaves with a consume — and a burst coalesces into ONE line,
# because every printed line is a separate wake. The baseline is taken from the
# first answer the broker actually gives, so a down broker never fakes an empty
# inbox and pre-existing mail (the SessionStart drain's job) never wakes.
#
# Bash on purpose: the compiled bun binary block-buffers stdout to pipes, which
# starves the monitor stream. `echo`/`printf` flush per line.
set -u

SID="${CLAUDE_CODE_SESSION_ID:-}"
[ -n "$SID" ] || exit 0 # not inside a session — nothing to watch

IPC_HOME="${CLAUDE_IPC_HOME:-$HOME/.claude-ipc}"
CIPC="${CLAUDE_IPC_BIN:-$(command -v claude-ipc || echo claude-ipc)}"
INTERVAL="${IPC_WATCH_INTERVAL:-10}"

# Which mailbox to watch is decided fresh on every tick, never cached: a session
# renames itself mid-flight and an alias read once at startup goes stale, leaving the
# watcher polling a mailbox nobody writes to — silently, for good. A missing file is
# likewise a wait, not an exit. And only the line ending is stripped, never content:
# deleting all whitespace turned a real alias ("fix auth bug") into one the registry
# had never heard of, with the same silent result.
ALIAS_FILE="$IPC_HOME/alias-by-sid/$SID"
current_alias() { [ -s "$ALIAS_FILE" ] && tr -d '\r\n' < "$ALIAS_FILE"; }

STATE="$(mktemp -d "${TMPDIR:-/tmp}/ipc-watch.XXXXXX")"
trap 'rm -rf "$STATE" 2>/dev/null' EXIT
: > "$STATE/seen"

# Diagnostics go to a file, never to stdout: every stdout line here IS a wake, so a
# debug print would spend a whole agent turn saying nothing. This log is the only
# place to see which mailbox a watcher settled on and why it went quiet — and it is
# capped, because a process that runs for the life of a session and never rotates its
# log is just a slow disk leak.
LOG="$IPC_HOME/logs/watch-inbox-$SID.log"
LOG_MAX_BYTES="${IPC_WATCH_LOG_MAX:-262144}"
mkdir -p "$IPC_HOME/logs" 2>/dev/null || true
log() {
  printf '%s %s\n' "$(date '+%H:%M:%S')" "$*" >> "$LOG" 2>/dev/null || true
  local size
  size="$(wc -c < "$LOG" 2>/dev/null || echo 0)"
  if [ "${size:-0}" -gt "$LOG_MAX_BYTES" ]; then
    tail -n 200 "$LOG" > "$LOG.tmp" 2>/dev/null && mv -f "$LOG.tmp" "$LOG" 2>/dev/null
  fi
}
log "watcher up (sid=$SID interval=${INTERVAL}s)"

# The loop cannot run without python3. Absent, every tick fails identically and the
# session is deaf with nothing to show for it — the exact silence this whole watcher
# exists to prevent. So say it once, out loud, on the one channel the agent reads.
PY="${IPC_WATCH_PYTHON:-python3}"
if ! command -v "$PY" > /dev/null 2>&1; then
  log "FATAL: python3 not found — no wake surface for this session"
  printf 'ipc: WAKE SURFACE DOWN — python3 is not on PATH, so this session will not be woken by incoming mail. Peers can still reach you at a turn boundary.\n'
  exit 1
fi

# Outlive our Claude and we are just a timer burning a poll every 10s forever.
#
# Watching our own parent is not enough: Claude spawns us through a shell that goes on
# waiting for us, so when Claude dies that shell survives and we never look orphaned.
# The session process is our grandparent, so hold onto it and stop when IT goes. The
# reparented-to-init check still covers the simpler topologies.
ORPHAN_REASON=""
# The session process is our grandparent; an env override exists only so a test can point
# this at a process it controls and kill it to prove the orphan-exit path.
SESSION_PID="${IPC_WATCH_SESSION_PID:-$(ps -o ppid= -p "${PPID:-0}" 2>/dev/null | tr -d ' ')}"
case "$SESSION_PID" in ''|0|1) SESSION_PID="" ;; esac
log "watching session pid ${SESSION_PID:-unknown}"

orphaned() {
  if [ "$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')" = "1" ]; then
    ORPHAN_REASON="reparented to init"
    return 0
  fi
  if [ -n "$SESSION_PID" ] && ! kill -0 "$SESSION_PID" 2>/dev/null; then
    ORPHAN_REASON="session pid $SESSION_PID is gone"
    return 0
  fi
  return 1
}

# One snapshot of EVERY watched mailbox (all this session's aliases + the
# project's) as flat lines: id<TAB>kind<TAB>from<TAB>box<TAB>one-line body head<TAB>wake (0 or 1).
# Exits non-zero when the PRIMARY box didn't come back as JSON (broker down, CLI
# missing), so a dead broker is a skipped tick — never mistaken for an empty
# inbox. Sibling boxes are best-effort: one unreadable sibling must not deafen
# the primary. Double quotes only inside the single-quoted program (backslash
# escapes there break under bash single quotes).
snapshot() {
  local primary="$1"
  {
    for box in "$@"; do
      printf '%s\n' "===IPC-BOX $box==="
      "$CIPC" inbox "$box" 2>/dev/null
    done
    printf '%s\n' "===IPC-BOX --project==="
    CLAUDE_IPC_ALIAS="$primary" "$CIPC" inbox --project 2>/dev/null
  } | "$PY" -c '
import sys, json
primary = sys.argv[1]
name, buf, chunks = None, [], []
for line in sys.stdin:
    if line.startswith("===IPC-BOX ") and line.rstrip().endswith("==="):
        if name is not None:
            chunks.append((name, "".join(buf)))
        name, buf = line.rstrip()[11:-3].strip(), []
    else:
        buf.append(line)
if name is not None:
    chunks.append((name, "".join(buf)))
for box, chunk in chunks:
    origin = "project" if box == "--project" else box
    try:
        msgs = json.loads(chunk).get("messages", [])
    except Exception:
        if origin == primary:
            sys.exit(3)  # own inbox unreadable = broker down; the rest are best-effort
        continue
    for m in msgs:
        if box == "--project" and (m.get("contextPtr") or {}).get("wake") and not m.get("projectMember"):
            continue
        head = " ".join(str(m.get("body") or "").split())[:120]
        wake = "1" if (m.get("contextPtr") or {}).get("wake") else "0"
        print(str(m.get("id")) + "\t" + str(m.get("kind")) + "\t" + str(m.get("fromAlias")) + "\t" + origin + "\t" + head + "\t" + wake)
' "$primary"
}

ALIAS=""
WATCHED=""
baselined=""
broker_ok=""
while :; do
  if orphaned; then
    log "session gone ($ORPHAN_REASON) — stopping"
    exit 0
  fi
  now_alias="$(current_alias || true)"

  # No alias yet (SessionStart hasn't written it, or this session never joined):
  # keep waiting. Exiting here is what used to strand a session with no wake
  # surface and no error to show for it.
  if [ -z "$now_alias" ]; then
    sleep "$INTERVAL"
    continue
  fi

  # The session adopted a new name. Follow it, but KEEP the seen-set: message ids
  # are globally unique, so nothing is confused by the switch, and mail already
  # waiting in the adopted mailbox is mail nobody has handed us yet — a successor
  # session inheriting a dead peer's alias (see `claude-ipc orphans`) must be woken
  # for it, not silently robbed of it. Re-baselining here would mark that unread
  # backlog as history and drop it for good.
  if [ "$now_alias" != "$ALIAS" ]; then
    log "watching mailbox: $now_alias${ALIAS:+ (renamed from $ALIAS)}"
    ALIAS="$now_alias"
  fi

  # Just the session's own alias box: the broker session-scopes a personal inbox
  # read (Router.sessionBoxes), so reading one alias returns the whole session's
  # mail — sibling boxes included. This used to be re-derived here in shell (a
  # peers query + filter), the second implementation of session-scoping that could
  # silently collapse to one box and ghost a live session (B10). One authority now.
  WATCH="$ALIAS"
  if [ "$WATCH" != "$WATCHED" ]; then
    log "watching mailbox: $WATCH"
    WATCHED="$WATCH"
  fi

  # shellcheck disable=SC2086 — $WATCH is a deliberate word-split list
  if cur="$(snapshot $WATCH)"; then
    [ -n "$broker_ok" ] || { log "broker answering"; broker_ok=1; }
    # awk, not rg: this loop is the wake surface, and a missing binary here fails
    # silently (the pipeline's error is swallowed, cur_ids comes out empty, and the
    # watcher simply never wakes again). Depend only on what POSIX guarantees.
    printf '%s\n' "$cur" | cut -f1 | awk 'NF' | sort -u > "$STATE/cur_ids" || true
    # The one baseline, taken at startup only: whatever is already in the mailbox
    # when the session opens was handed over by the SessionStart drain, so it is
    # history rather than a wake. Every later tick — including after a rename —
    # diffs against the seen-set instead, so nothing that arrives afterwards can
    # be mistaken for backlog.
    if [ -z "$baselined" ]; then
      cp -f "$STATE/cur_ids" "$STATE/seen"
      baselined=1
      log "baseline: $(wc -l < "$STATE/cur_ids" | tr -d ' ') already-known message(s)"
    else
      new="$(comm -13 "$STATE/seen" "$STATE/cur_ids")"
      if [ -n "$new" ]; then
        wake="$(printf '%s\n' "$cur" | "$PY" -c '
import sys
new_ids = set(sys.argv[1].split())
primary = sys.argv[2]
items, boxes = [], []
seen_msgs = set()
for line in sys.stdin:
    parts = line.rstrip("\n").split("\t")
    if len(parts) < 5 or parts[0] not in new_ids:
        continue
    if parts[1] in ("query", "request", "response") or (len(parts) > 5 and parts[5] == "1"):
        # A broadcast lands the SAME message in every one of our boxes —
        # one message is one item, not one per mailbox it reached.
        if parts[0] in seen_msgs:
            continue
        seen_msgs.add(parts[0])
        box = parts[3]
        tag = ", project" if box == "project" else ("" if box == primary else ", to " + box)
        if box not in boxes:
            boxes.append(box)
        items.append(parts[1] + " from " + parts[2] + " (" + parts[0] + tag + "): " + parts[4])
if items:
    # Point the read at the box that actually holds each item — a session woken for
    # mail on a sibling alias must not be sent to drain the wrong mailbox.
    reads = ["claude-ipc inbox --project" if b == "project" else "claude-ipc inbox " + b for b in boxes]
    # This line IS the wake: the only thing an idle agent sees before it reads its mail.
    print(("ipc: " + str(len(items)) + " actionable — " + "; ".join(items))[:380]
          + " — read: " + " · ".join(reads))
' "$new" "$ALIAS")"
        if [ -n "$wake" ]; then
          printf '%s\n' "$wake"
          log "WAKE: $wake"
        fi
        cat "$STATE/cur_ids" "$STATE/seen" | sort -u > "$STATE/seen.next"
        mv -f "$STATE/seen.next" "$STATE/seen"
      fi
    fi
  else
    [ -z "$broker_ok" ] || { log "broker not answering; ticks skipped until it returns"; broker_ok=""; }
  fi
  sleep "$INTERVAL"
done
