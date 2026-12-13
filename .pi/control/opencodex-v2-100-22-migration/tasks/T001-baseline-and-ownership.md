# T001 — Freeze baseline, reconcile lineage and ownership

Status: ACTIVE
Work area: OpenCodex repository reconnaissance; read-only deployment verification

## Objective
Freeze the complete pre-migration state and establish trustworthy Git, collaboration, deployment, and local-enhancement evidence before changing product source.

## Inputs
- Goal: `../goal.md`
- Plan: `../plan.md`
- Local repo: `/home/charles/Workspaces/3rdparty/opencodex`
- Pinned target: `v2.100.22` / `2f939dc8f2d7396d657bc025bf07ea276276c3e0`

## Required work
- [x] Capture full HEAD SHA, branch, status, remotes, tracking refs, target tag and commit SHA.
- [ ] Record the initial clean/dirty transition and identify the provenance/owner of modified `AGENTS.md`; do not edit, stage, stash, or reset it.
- [ ] Reconcile the sole configured `origin` with prior control-file evidence of an `upstream` remote. Fetch/remote mutation only if safe and non-disruptive; otherwise record the precise discrepancy.
- [x] Initial ancestry/first-parent/patch-equivalence reconnaissance completed; detailed old upstream-base determination and per-file classification remains in progress. `git cherry v2.100.22 <old-HEAD>` reports 61 patch-unique commits (including imported release/promotions), not an assertion of 61 authored local features. First-parent range since scaffold contains 1,999 commits; common ancestor to release has 154 release commits while old HEAD carries extensive integrated history. Do not bulk replay these commits.
- [ ] Read relevant `.pi/control/` goals and completed task reports, including GPT-6 migration, repository setup, routing qualification, switch/restart, and deployment decisions.
- [ ] Establish whether Codex A owns any concurrent worktree/process and avoid its files and runtime.
- [ ] Inspect VM112 deployment via read-only metadata/state where access is authorized; establish actual artifact/version, identity, service ports, UID 997, tun0-only/fail-closed and traffic split claims. Do not print secrets or expose credentials.
- [ ] Confirm existing deployment/persistence/rollback artifact paths from repository source and sanitized records.
- [ ] Write findings and evidence identifiers here; mark unresolved items explicitly.

## Architecture ruling
The user authorizes a new migration branch in the existing repository, rooted at the exact v2.100.22 commit. Preserve old branch and HEAD; no additional worktree. Do not let normal merge conflicts stop implementation; resolve by selective source adaptation based on the enhancement inventory. Former GPT-6 T001 remains genuinely unqualified until shadow gates pass.

## Safety boundaries
- No formal service restart, stop, switch, deployment, config mutation, firewall/network changes, or production OAuth refresh.
- No edits to collaborator-owned `AGENTS.md` or Codex A's `server/codex/quota-ab/`.
- No worktree creation, history rewrite, or force push. Branch creation from the pinned release is explicitly authorized.
- Do not use `dev` or `main` as the migration baseline.

## Completion
Baseline and ownership are documented with full hashes; deployment facts are directly verified or clearly marked inaccessible; T002/T003 can proceed without guessing or trampling concurrent work.

## Findings
- Frozen old branch: `codex/expert-gpt6-routing-package` → `8134d1f05ac6d9aa18e4cd0f01f086f741e71eab` (still tracks matching `origin` branch).
- Pinned release: `v2.100.22` → `2f939dc8f2d7396d657bc025bf07ea276276c3e0`. `git ls-remote git@github.com:lidge-jun/opencodex.git HEAD refs/tags/v2.100.22` confirmed the upstream tag resolves to the same target SHA; remote HEAD is recorded but not used as baseline.
- Common ancestor old HEAD / target: `ecd3adae75980a24cc624f3d7d461e0c7e4523b4`.
- Safely created local branch `codex/opencodex-v2-100-22-migration` at exactly `2f939dc8f2d7396d657bc025bf07ea276276c3e0` using `git branch` without checking it out; old branch remains checked out and unchanged because checkout would overwrite collaborator modification.
- Current worktree has collaborator change `AGENTS.md` (one added `.pi/control` documentation bullet) and this new goal directory untracked. Neither was staged, stashed, or overwritten. Current branch remains old branch.
- Only remote configured is `origin` (`git@github.com:charleslai2000/opencodex.git`). Historical repository-setup record reports an `upstream` remote at the time of that record; no mutation was made to remotes. Read-only upstream `ls-remote` confirmed target tag.
- `git cherry v2.100.22 <old-HEAD>` showed 61 patch-unique commits, including clearly imported release promotions and local feature families; first-parent history from initial scaffold comprises 1,999 commits. These counts do not identify local-only work on their own. Actual source diff is large (623 changed paths in selected src/ops/scripts/tests scope); perform grouped semantic inventory rather than bulk cherry-pick.
- Historical local feature families visible in old branch first-parent commits include adaptive routing V1/V1.1 and Pi gates, preset/provider switching, deployment/switch guard, request trace/history/usage/cache observations, and GPT-6 work. Former `.pi/control/gpt6-upstream-migration/tasks/T001-gpt6-source-artifact-shadow.md` states shadow qualification failed and T001 remains blocked; do not report it as accepted.
- Historical deployment evidence names PC01 formal systemd OpenCodex on port 3456, service user `dev-codex`, immutable artifact `/opt/opencodex-gpt6-cab39de77`; this is historical, not current VM112 verification. No direct VM112 read-only connection/identity has been established in this task yet. `ops/runbooks/production-deployment.md` documents a sole `opencodex.service` on :3456 plus a separate firewall unit; reconcile host and records before any candidate deployment planning.
- Codex A ownership/runtime state has not been directly probed. No files under `server/codex/quota-ab/` were accessed or changed.
- Current branch has NOT been switched; the branch creation is local only. Do not push the migration branch until implementation/review and destination policy are confirmed.
