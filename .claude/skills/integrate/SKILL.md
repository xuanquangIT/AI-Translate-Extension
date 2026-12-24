---
name: integrate
description: Merge a batch of completed LingoFlux task branches into integration/<batch>, resolve conflicts, run the full verification, and report. Use when an Orchestrator dispatches the integration step.
---

<!-- GENERATED from .agents/skills/integrate/SKILL.md by scripts/sync-agent-config.mjs. Edit the source, then run npm run sync:agents. -->

# Integrate

Input from the Orchestrator: batch name, ordered task branches, base (`main` unless stated).

## Steps

1. Create `integration/<batch>` from the current fetched base in your own clean repo-owned worktree. Preserve dirty checkouts.
2. Merge task branches **in the given order** with `git merge --no-ff task/<id>-<slug>` (keeps each task visible for
   review; the final PR is squash-merged into `main` anyway).
3. Conflicts:
   - Mechanical (imports, adjacent lines, list entries, docs tables) → resolve, keeping both intents.
   - Semantic (two tasks changed the same behavior differently) → stop; report `blocked` with the two branches, the
     file:line, and your recommended resolution.
4. After all merges: reuse verified installed dev dependencies; `npm ci` only if needed and authorized by download constraints, then `npm run verify`.
5. Failures caused by the combination (each branch passed alone) → fix only the integration seam (imports, registry
   entries, doc rows), commit as `fix(integration): …`. Anything bigger → report `failed` with the failing test names.
6. If asked to open a PR and merge, follow [Git workflow](../../../docs/GIT_WORKFLOW.md): inspect public
   history/identity, preserve local checkpoints, use a clean publication branch when needed, wait for CI and
   resolve review findings. Verify the precise merged commit and target ref; no direct main push, force or admin
   bypass. Do not delete a branch/worktree solely because a squash PR reports merged. Keep rollback refs and
   stable build/model files; run the guarded cleanup dry run before any allowed cleanup. No tag or release.

## Report

```text
STATUS: done | blocked | failed
TASK: integrate <batch>
BRANCH: integration/<batch>
CHANGED: merged <n> branches; seam fixes: <paths or none>
TESTS: npm run verify → pass|fail (<n> tests, <failures>)
DECISIONS: <conflict resolutions, one line each>
BLOCKER/NEXT: <or none>
```
