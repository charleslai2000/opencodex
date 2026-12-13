# Plan: OpenCodex v2.100.22 migration and local-strengthening recovery

## Active task
- T001 — Freeze baseline, reconcile lineage/ownership, verify target and deployment evidence.

## Task DAG

1. **T001 — Baseline, lineage, and ownership reconciliation** (active)
   - Architecture ruling authorizes creating a new branch in this existing repo directly from the pinned release. Preserve the old branch and collaborator modifications; no new worktree.
   - Record HEAD, branch, remotes, worktree status, target tag/object, merge base, historical upstream baseline candidates, and relevant local commit groups.
   - Inspect `.pi/control/` records and repository-local instructions for migration/deployment constraints.
   - Treat collaborator-modified paths as owned: establish provenance or exclude them; never reset or overwrite them.
   - Verify deployment version/topology using read-only sources and only permitted access. Do not start/stop/reconfigure any service or refresh credentials.
   - Output: `tasks/T001-baseline-and-ownership.md`; immutable baseline identifiers recorded before edits.

2. **T002 — Upstream release feature audit** (depends on T001)
   - Audit the pinned release for #9561 Astra/model mapping/prompt cache, #9149 included-vs-extra credits strategy, #9134 balances/overage/reset distinction, Codex quota history, WHAM, and Responses usage parsing.
   - Compare source/tests at release against the pre-migration baseline and local code; identify native coverage vs gaps.
   - Output: feature-by-feature retain/replace/adapt/deprecate matrix.

3. **T003 — Local enhancement inventory and migration design** (depends on T001, T002)
   - Trace routing/presets, provider switching, Chat Completions/Responses adaptation, request history/token/actual-model recording, OAuth refresh ownership/credential sync, deployment persistence/rollback, and Pi contract.
   - Consult existing control records and actual code; classify each enhancement as upstream-covered, retain unchanged, adapt, or retire with evidence.
   - Agree on safe integration mechanics without creating worktrees or rewriting history. Keep source migration on the pinned release baseline.
   - Output: reviewed migration ledger and implementation sequence.

4. **T004 — Create release-based migration branch and selectively port enhancements** (depends on T001 and T003; may proceed by subsystem after its inventory is complete)
   - Create the new migration branch in this same repo at the pinned release commit, after protecting/snapshotting collaborator modifications and verifying the old branch remains intact.
   - Do not use `dev`/`main` as baseline. Do not bulk cherry-pick or merge the long divergence. Use selective source-level adaptation and tests.
   - Keep changes incremental; commit/push substantive WIP only after confirming branch policy, collaborator ownership, remote, and destination.
   - Output: candidate source and tests.

5. **T005 — Quota contract for Codex A** (parallel with T004 once source is understood)
   - Read the actual quota handler, parser, and response types; report path/method/auth, fields, raw numeric precision, nullability/provenance/time semantics, and a safe call example.
   - Provide to Codex A without touching `server/codex/quota-ab/`.

6. **T006 — Focused verification and candidate packaging** (depends on T004)
   - Run focused tests for changed systems, typecheck, relevant build, and compatibility checks for models, provider routing, streaming, tool calls, usage accounting, quota observation, and Pi contract.
   - Use isolated non-production state only. Never use production OAuth credentials in a second refresh owner.
   - Produce a reproducible candidate/artifact and verify deploy config persistence and rollback mechanics without applying to VM112.

7. **T007 — Review package and stage report** (depends on T005, T006)
   - Generate actual `old-baseline → candidate` and `v2.100.22 release → candidate` diffs in `/tmp/opencodex-upgrade/`.
   - Include exact SHAs, local enhancement disposition, verification results/blockers, quota contract, deployment/rollback steps, remote/worktree state.
   - Formal VM112 remains untouched pending white-box approval.

## Current state
- Goal and plan now incorporate the user's architecture ruling. No product-source migration edits have been made under this goal.
- Existing branch is not based on the target release; common ancestor is `ecd3adae75980a24cc624f3d7d461e0c7e4523b4`. Architecture explicitly authorizes the new same-repo branch at the target release; preserve the old branch unchanged.
- Initial status was clean; a later status showed `AGENTS.md` modified. It must be treated as collaborator-owned until provenance is clear.
- Only `origin` was present at initial inspection. Historical notes mention an upstream remote; reconcile without mutating user config unexpectedly.
- Target tag/object exists locally: `v2.100.22` = `2f939dc8f2d7396d657bc025bf07ea276276c3e0`.

## Stop conditions
- Any proposed operation risks changing VM112 formal runtime, production OAuth refresh ownership, Codex A's owned tree, collaborator-modified files, or protected branch/history; stop and report concrete evidence rather than bypassing the boundary.
- If deployment identity cannot be read-only verified, do not infer it from stale records and do not deploy.
- If quota precision cannot be proven from parser/handler types and tests, report it as unresolved rather than claiming raw fidelity.
