---
name: launch
description: Ship a Bodo feature branch — run the CI checks locally, commit, open a PR into main on the parkerwatts21/bodo fork, wait for CI, merge, then rebuild the desktop app and relaunch it.
disable-model-invocation: true
---

# Launch (Bodo)

Takes the work on a feature branch all the way into the running Bodo desktop app. Invoking `/launch` is the user's permission to commit, push, open a PR, merge into `main`, rebuild the app and relaunch it.

The repo is `/Users/parkerwatts/Developer/bodo`. Two remotes:
- `origin` = `parkerwatts21/bodo` (the user's fork, **ship here**)
- `upstream` = `brijr/bodo` (**never** push or open PRs here)

Always pass `--repo parkerwatts21/bodo` to `gh`, because `gh` may otherwise default to the upstream repo.

Task branches (`bodo/...`) usually live in a Bodo worktree under `~/Library/Application Support/Bodo/worktrees/<projectId>/<slug>`. Run branch commands from that worktree; run merge and build steps from the main repo.

## Steps

### 1. Preflight

- The branch must be a feature branch, not `main`.
- `git fetch origin --prune`. Note how far `origin/main` has moved past the branch (`git rev-list --count HEAD..origin/main`). If it's behind, `git merge origin/main` and resolve.
- `git status --short`: decide which files belong to this launch. Never stage `dist/`, `desktop/dist/`, `desktop/out/`, `node_modules/`, `.env*` or `*.sqlite*`.

### 2. Run CI locally

Mirror `.github/workflows/ci.yml`. Fix real failures before committing.

Root (bun):
- `bun install --frozen-lockfile` (only if `node_modules` is missing or stale)
- `bun run build:web`
- `bun run typecheck`
- `bun test`

tsnet (only if `tsnet/` changed): `cd tsnet && go vet ./... && go build ./...`

Desktop (not in CI, but always check it when `desktop/` changed):
- `cd desktop && npm run typecheck`
- `cd desktop && npm run build`

Don't "fix" unrelated pre-existing failures. Report them instead.

### 3. Commit

- Stage files **by name**. Never `git add -A` or `git add .`.
- Plain-English subject in the style of the existing log ("Add …", "Restore …", "Group …"), under 72 characters, body for the "why". End with the commit attribution trailer from the system reminder.

### 4. PR into main

1. `git push -u origin <branch>`
2. `gh pr create --repo parkerwatts21/bodo --base main --head <branch>` with a Summary and Test plan, ending with the PR attribution line from the system reminder.
3. Poll `gh pr view <n> --repo parkerwatts21/bodo --json mergeable --jq .mergeable` until it's not `UNKNOWN`. If `CONFLICTING`: `git merge origin/main`, resolve, commit, push, re-check.

### 5. Wait for CI

Run `gh pr checks <n> --repo parkerwatts21/bodo --watch --interval 20` in the background and wait. Checks are **app** and **tsnet**.

- Red: `gh run view <run-id> --repo parkerwatts21/bodo --log-failed`, fix on the branch, push, wait again. After three red rounds, stop and report.
- If the PR has no checks after a few minutes (Actions disabled on the fork), rely on the local run from step 2 and say so in the report.

### 6. Merge

- `gh pr merge <n> --repo parkerwatts21/bodo --merge --delete-branch`
- In the main repo: `git checkout main && git pull --ff-only origin main`.
- If the branch came from a Bodo task, move the task to done: `curl -s -X PATCH http://127.0.0.1:4777/tasks/<id> -H 'Content-Type: application/json' -d '{"status":"done"}'`.

### 7. Rebuild the desktop app

From `desktop/`: `npm run dist`. This writes `desktop/dist/mac-arm64/Bodo.app`, which is the app the user runs.

### 8. Relaunch Bodo

Relaunching kills every agent that runs as a direct child of the app: always the PM agent, plus any task agent not yet running in tmux.

1. List the agents that would die: `ps -axo pid,ppid,command | grep claude` and match the PPID to the Bodo PID (`pgrep -x Bodo`). Use `lsof -a -d cwd -p <pid>` to see which task each one belongs to.
2. If any task agent other than the one you're running in would be killed, **stop and ask the user** before relaunching.
3. Relaunch with a detached script so it survives this session dying with the app:
   `nohup sh -c 'sleep 2; osascript -e "quit app \"Bodo\""; sleep 4; open "/Users/parkerwatts/Developer/bodo/desktop/dist/mac-arm64/Bodo.app"' >/dev/null 2>&1 &`
4. Write the report (PR link, merge commit, CI result, build result) **before** step 3, since you may be killed by it.

## Rules

- Never merge into `main` with a failing or pending check (unless the fork has no checks at all, see step 5).
- Never force-push, never use `--no-verify`, never delete `main`, never push to `upstream`.
