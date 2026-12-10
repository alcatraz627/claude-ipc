# claude-ipc: instructions for Codex and other agents

Read `CLAUDE.md` in this folder first; everything in it applies to you.

## Entry-point proof (owner ruling 2026-12-10)

Never write that a screen, CLI verb, page or dashboard view works, or was
tested, unless you launched the BUILT entry point in the owner's real state
with nothing planted to make it pass, and captured what it showed. A test that
seeds a token, row or fixture does not count. Each such claim in a handback
carries:

`Entry-point proof: <command run> · <state it ran in> · <captured output path>`

If you could not run it, write `UNCONFIRMED: <entry path> not run` and do not
claim it works. Reviewers treat a claim without this line as unverified.
