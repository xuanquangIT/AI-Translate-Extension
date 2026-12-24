---
name: safari
description: Build, debug and verify LingoFlux on Safari macOS and its optional Apple Silicon local translation helper, preserving Chromium compatibility and local permissions.
---

<!-- GENERATED from .agents/skills/safari/SKILL.md by scripts/sync-agent-config.mjs. Edit the source, then run npm run sync:agents. -->

# Safari and local MT

Read [architecture](../../../docs/ARCHITECTURE.md), the relevant [contracts](../../../docs/CONTRACTS.md),
[testing matrix](../../../docs/TESTING.md) and [local MT guide](../../../docs/LOCAL_MT.md) only as needed.

- Keep shared JS and common source manifest; generate fixture, named-host or interactive Safari targets.
  Use the interactive target for real browser testing. Do not widen host permissions or move credentials to content
  scripts; Safari enrollment and actual browser grant are separate checks.
- Preserve the current checkout and use a repo-owned linked worktree. Keep durable unpacked builds in
  `.builds/<name>` using `node scripts/worktree-artifacts.mjs build --name <name>` from the clean worktree.
  Verify the manifest and build SHA. Reload an already-installed temporary extension when possible; refresh the
  affected test tab if injection is stale. Installation/authentication is the owner's action, never bypass it.
- Start with focused unit/contract tests and `npm run verify`. `npm run smoke:webkit` uses a nonpersistent
  WebKit controller and mock loopback bridge. Do not run it on occupied fixture/helper ports; never stop an active,
  unrelated translation. Restore a deliberately paused idle helper after the test.
- With existing model weights and real helper confirmed cold, run `npm run smoke:webkit:real-local-page`
  (Gemma) or `npm run smoke:webkit:real-local-page -- --index` (Index). Test cold lazy load, model switch, policy,
  immediate release and scroll/restore with synthetic data. Check status and local listener ownership; don't
  download weights, run heavyweight inference, or install a LaunchAgent without applicable authorization.
- Actual Safari UI validation uses a dedicated test window and synthetic fixture. Check popup sizing/dark contrast,
  website grant/revoke, T/floating/context selection, whole-page/restore, history, read-aloud R/Esc and local policy.
  Keyboard navigation may work when automation clicks dismiss the native toolbar popover. WebKit isolated success
  is not evidence that a native Safari click or permission prompt succeeded. Record exact gaps and ask for manual
  intervention only if required. Don't access personal browsing content or live BYOK keys.
- Verify the local bridge only listens on loopback, upstream is authenticated, model discovery/status are cold,
  one chosen model at a time, release cancels pending jobs, idle timer uses completed translation not status polls.
  Stop test fixtures, restore the prior policy, release the test model, retain the user's approved lightweight helper.

Do not add a release tag, sign, publish, or change system security settings when asked only for migration/testing.
