# Goal: OpenCodex v2.100.22 migration and local-strengthening recovery

## Authorized outcome
Migrate this OpenCodex fork to the official stable release `v2.100.22` (`2f939dc8f2d7396d657bc025bf07ea276276c3e0`) as the upstream product baseline, while preserving and minimally adapting valuable local functionality. Deliver a reproducible deployable candidate, focused verification, two review diffs, and an explicit rollback plan. Do not replace the formal VM112 instance before white-box review approval.

## Scope
- Freeze and document the full pre-migration repository baseline and determine historical upstream lineage and local changes.
- Verify actual deployment identity/version and relevant operations constraints using read-only inspection before proposing deployment.
- Reconcile the target release's model, caching, quota, WHAM, Responses usage, and Codex quota-history behavior with local functionality; preserve native upstream implementations where they cover the requirement.
- Rebase the product result conceptually and operationally on the pinned release without using `dev` or `main` as the migration baseline. Preserve applicable local routing/preset, provider/protocol, request-history/usage, OAuth refresh ownership, deployment, persistence, and rollback enhancements using the existing source and decision records as evidence.
- Preserve Pi integration contracts and existing network architecture. Do not start a second production OAuth refresh owner.
- Build and test an isolated candidate, report quota observation interface/fields/precision/use to Codex A, and produce the old-baseline→candidate and release→candidate Git diffs under `/tmp/opencodex-upgrade/` for white-box review.

## Collaboration boundaries
- Codex A owns `server/codex/quota-ab/`; do not edit or interfere with that tree/worktree. Provide the verified quota interface contract promptly when established.
- This agent owns the OpenCodex repository and its existing deployment facilities only. Do not modify Codex A's work.

## Constraints
- Do not use upstream `dev` or `main` as the migration baseline; target only the pinned release commit above.
- No history rewrite, force push, or duplicate worktree/repository.
- Do not discard local behavior merely to resolve merge conflicts; prefer upstream implementations where equivalent.
- Do not change network architecture or break the established Pi contract.
- Do not replace or mutate the formal VM112 production instance before white-box review approval.
- Do not launch another instance that could refresh production OAuth credentials.
- Make substantive work-in-progress commits/pushes as appropriate to existing branch policy; never push without ensuring the right branch/remote and collaboration safety.

## Completion condition
A migration candidate is based on the pinned release and includes the verified, retained local enhancements; relevant focused regression tests and build/typecheck pass or remaining failures are explicitly classified; actual quota API shape and precision are documented for Codex A; deployment and exact rollback steps are prepared; both requested Git diffs and a stage report are present in `/tmp/opencodex-upgrade/`. Formal production remains unchanged until explicit review approval.

## Architecture ruling (authorized)
- Retain old branch `codex/expert-gpt6-routing-package` and its HEAD `8134d1f05ac6d9aa18e4cd0f01f086f741e71eab` unchanged.
- Create a new migration branch in this existing repository, based exactly on pinned release commit `2f939dc8f2d7396d657bc025bf07ea276276c3e0`.
- Do not create another worktree. Do not rewrite old history. Protect `AGENTS.md` and all collaborator changes.
- Reconstruct local enhancements using `.pi/control/`, deployment records, source, first-parent history, `git cherry`, patch-id and real file diffs. The large divergence count is not equivalent to local-authored change count; no blind bulk merge/rebase/cherry-pick.
- Use upstream-native implementations for covered features; selectively adapt locally unique, still-valid enhancements. Keep the real incomplete status of former GPT-6 T001; do not claim its shadow gate passed.
- Prioritize quota/quota-history/request-history call-chain comparison and deliver verified API contract to Codex A early.
- Continue through migration, targeted validation, reproducible candidate and review package; do not stop for ordinary conflicts. Do not switch formal VM112 before review.

## Initial verified state
- Checkout: `/home/charles/Workspaces/3rdparty/opencodex`.
- Current branch: `codex/expert-gpt6-routing-package`.
- Pre-migration HEAD observed: `8134d1f05ac6d9aa18e4cd0f01f086f741e71eab`.
- Target release: `v2.100.22`, commit `2f939dc8f2d7396d657bc025bf07ea276276c3e0`.
- At initial reconnaissance, tracked/untracked status was clean; a later check observed a modified `AGENTS.md`. Treat that file as collaborator-owned and do not overwrite it; determine provenance before relying on a clean baseline.
- Only `origin` was configured at initial reconnaissance, pointing to `git@github.com:charleslai2000/opencodex.git`; historical control notes report an upstream remote, so reconcile safely.
- Formal VM112 runtime identity/version and the precise deployment topology have not yet been directly verified in this goal.

## State
ACTIVE — baseline and ownership verification is the first gate; no migration implementation or production deployment is yet claimed.
