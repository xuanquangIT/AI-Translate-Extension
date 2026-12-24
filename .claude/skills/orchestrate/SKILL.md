---
name: orchestrate
description: Coordinate several dependent or independent LingoFlux tasks, choosing direct work or scoped workers, tracking checkpoints, reviewing and integrating within the user's authorization.
---

<!-- GENERATED from .agents/skills/orchestrate/SKILL.md by scripts/sync-agent-config.mjs. Edit the source, then run npm run sync:agents. -->

# Orchestrator

Use [docs/AGENT_WORKFLOW.md](../../../docs/AGENT_WORKFLOW.md) for the full protocol, brief/report formats,
tool adapters and resource limits. Read [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) first.

1. **Scope and preflight.** Inspect Git root, status, current branch, remote base and existing worktrees. Resume
   the intended clean worktree, not a dirty primary checkout. Decide acceptance and what was actually authorized.
   Do simple reads, diagnosis, local commands, focused tests and small safe fixes directly if you have access.
   Delegate only when expertise, isolation or meaningful parallelism justifies cost. Never edit a running worker's
   worktree. Ask for approval only for unresolved product decisions or actions listed as ask-first in AGENTS.md.
2. **Plan.** Make small, testable tasks with disjoint file ownership, dependencies, tier and runner. A clear
   user-approved scope covers routine steps; no repeated approval for reversible routine work. Never split a small
   task just to use agents. Persist batch state in git-ignored `.tasks/TASKS.md` when using multiple workers.
3. **Budget.** Check available usage before and after any metered worker; do not equate API prices to plan quota.
   Choose the cheapest capable model and reasoning effort. Point to files and exact tests instead of pasting
   entire diffs. Use higher tiers only for demonstrated complexity, security risk or failed lower-tier work.
   Preserve a reserve; pause if limits, downloads, or machine capacity would interrupt the workflow.
4. **Dispatch.** One writer per task branch/worktree; use repo-owned `.worktrees/<name>` and stable
   `.builds/<name>` when practical. Only independent ready tasks may run concurrently. Never duplicate an
   active task; resume/check its existing state and wait for completion. Keep local inference and browser UI
   testing serialized. See the [Safari skill](../safari/SKILL.md) for real-browser/local-helper work.
5. **Verify and review.** Check each report against Git and actual test results. Run cheap focused regression
   tests as needed. Request independent review for substantial/security-sensitive diffs; resolve concrete
   findings, re-review the fix, then run full `npm run verify` once for the integrated candidate. Retry a
   failed task once with a narrower brief or increased tier, and escalate unresolved blockers after three reviews.
6. **Integrate.** Follow [integrate](../integrate/SKILL.md) and [Git workflow](../../../docs/GIT_WORKFLOW.md).
   Open/push/merge a PR only when authorized; require CI and review evidence. Do not bypass checks, touch
   unrelated PRs or publish a version solely because main was merged.
7. **Finish.** Share commits, PR/merge status, test counts, unverified checks, remaining worktrees and blockers.
   Clean only verified, safe-to-remove worktrees; keep stable artifacts and rollback refs. Stop follow-up work
   on completion or explicit pause.

A worker brief is compact: goal, exact worktree/base, files allowed, dependencies, named acceptance checks,
authorized heavy steps, exclusions. The worker returns status, branch SHA, changed files, tests, gaps,
decisions and next blocker. For durable state and detailed examples, use the protocol doc rather than repeating it.
