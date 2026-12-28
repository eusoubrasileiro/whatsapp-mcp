# Sourced by pre-commit and pre-push: one gate at a time in this worktree. Two gates here share
# coverage/ and dist/, so an overlap could judge one commit by another's coverage. The hook's
# children hold the lock too, on purpose: a test run left behind still writes to those folders, so
# the next gate waits for it. The kernel frees the lock when the last of them ends. Other worktrees
# and repositories never wait on it.
if [ -z "${CI-}" ] && command -v flock >/dev/null 2>&1; then
  exec 7>"$(git rev-parse --git-path worktree-gate.lock)"
  flock -n 7 || echo "gate: waiting for the other commit or push running in this worktree"
  flock -w 2700 7 || { echo "gate: this worktree was still busy after 45 minutes" >&2; exit 1; }
fi
