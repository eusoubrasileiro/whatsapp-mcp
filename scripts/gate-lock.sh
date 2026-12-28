#!/bin/sh
# gate-lock.sh — run ONE gate leg under one token of its class (#732).
#
#   sh scripts/gate-lock.sh [--lane-only] <pool|stack|light> <command> [args...]
#
# Why: between July and October 2026 overlapping wahub test pools ran the 32 GB workstation out
# of memory 13 times, so every gate took one machine-wide lock for the whole hook. Measured on
# 19/11 a pool is 1.4–2.8 GB and fills the CPU, while about
# half of a gate is CPU-light and still held the whole machine. So the hook takes no lock any more
# (standards/workstation/husky/init.sh skips it where `.husky/per-leg-locks` exists) and each leg
# takes a token of its class:
#
#   pool    vitest pools, coverage, hermetic e2e, mutation, typecheck. Token 0 IS the old
#           machine lock, amiticia-heavy.lock, so other repos' hooks and old branches, which
#           still hold it for a whole hook, keep excluding every wahub pool.
#   stack   e2e-real, e2e-supabase, e2e-stack, stack:up: the one local Supabase stack.
#   light   lint, the static quality gate, the reviewer...: no token, no wait.
#
# Rules:
#   queue      first come, first served, per class. flock wakes its waiters in no order, so a leg
#              that polls a free token can be overtaken again and again (the first after-proof
#              queued one gate about 19 min). Every leg takes a place in <lock dir>/amiticia-gate/
#              queue-<class>/ first, and only the earliest live place may try for a token. A place
#              is a file its owner keeps flock'd, so a dead waiter's place is seen and skipped at
#              once, and one left behind is swept after 31 minutes. A place is kept while the leg is
#              refused admission, so a leg keeps its turn. A caller that sets AMITICIA_GATE_SHORT=1
#              takes its place as if it had come 30 minutes earlier: a turn of a few minutes does
#              not wait for the long runs in line, and passes none for ever.
#   admission  before trying a token, MemAvailable must cover the floor plus the class estimate
#              (and a configured cgroup's anon memory plus the estimate must fit its ceiling).
#              A refused leg holds nothing and retries every poll.
#   one token  a leg holds one token and never waits for another, so no deadlock can form: a
#              nested call for the same class runs straight through (AMITICIA_GATE_HELD); one
#              for another class exits 3 at once. AMITICIA_HEAVY_LOCK=held means a legacy holder
#              has the whole machine, so every class runs straight through, as before.
#   legacy     a stack leg never overlaps a legacy whole-machine holder: with its token taken, it
#              probes the machine lock, and if an old-style holder (owner line not starting
#              with "[") has it, the leg drops its token and waits. The new init.sh, in a repo
#              that has not opted in, waits for every stack token after taking the machine lock.
#   stale      the kernel drops a flock when its holder dies, and the lock is always probed with
#              flock itself, never read from an owner file, so a SIGKILLed leg or a stale owner
#              line blocks no one. The command inherits fd 9 on purpose: a leaked test worker
#              keeps its lane closed until it is really gone. Servers close it (proc-group.sh).
#   phase      a hook can keep one slot across a run of legs (gate_phase_begin in
#              .husky/lib/gate-steps.sh) so another job cannot slip in between them: it starts
#              `gate-lock.sh <class> sh scripts/gate-phase-holder.sh`, which holds the token until
#              the hook lets go or dies, and exports AMITICIA_GATE_HELD (and AMITICIA_GATE_PHASE,
#              which makes each leg's call here set the nice and the OOM score, once).
#   victim     oom_score_adj 900: the kernel kills a test worker, never a Claude session.
#   nice       pool legs run at nice +10, so the desktop and the stack legs get the CPU first.
#   wait       45 min, then fail naming the holder.
#   skip       A held machine lock, CI, no flock, or a missing default lock dir runs the command
#              directly. A missing explicit lock dir fails with exit 2, except for a leg that
#              runs unlocked anyway (light, or --lane-only with no lane of its own).
#   waits log  with GATE_LOCK_WAITS_FILE set (the hook's timing log, #729), each token taken
#              appends `<class>=<seconds waited>`.
#   --lane-only  when the class has no lane of its own, run unlocked instead of sharing the
#              pool's (stack:up holds its lane for a whole dev session; it must never hold the
#              machine lock that long).
#
# Config, ${AMITICIA_GATE_LOCK_CONF:-~/.config/amiticia/gate-lock.conf}, `key=value` lines:
#   pool=1  stack=1  floor_mb=4096  pool_mb=2800  stack_mb=1700  cgroup=<dir>  cgroup_max_mb=N
# Absent, stack shares the pool token and there is no admission check: one leg at a time, as
# before. Tokens: pool 0 is <lock dir>/amiticia-heavy.lock, the others <lock dir>/amiticia-gate/.
# The overrides (lock dir, meminfo, poll, wait) exist for the tests.
set -eu

lock_caller=${AMITICIA_GATE_LOCK_CALLER:-gate-lock}
unset AMITICIA_GATE_LOCK_CALLER
# Nanoseconds.
head_start=0
[ -z "${AMITICIA_GATE_SHORT-}" ] || head_start=1800000000000
unset AMITICIA_GATE_SHORT

usage() {
  echo "usage: gate-lock.sh [--lane-only] <pool|stack|light> <command> [args...]" >&2
  exit 2
}

lane_only=0
if [ "${1-}" = "--lane-only" ]; then
  lane_only=1
  shift
fi
[ $# -ge 2 ] || usage
class=$1
shift
case $class in
pool | stack | light) ;;
*)
  echo "gate-lock: unknown class '$class' (pool, stack or light)" >&2
  usage
  ;;
esac

[ "$class" = light ] && exec "$@"

if [ -n "${AMITICIA_HEAVY_LOCK-}" ] || [ -n "${CI-}" ] ||
  ! command -v flock >/dev/null 2>&1; then
  exec "$@"
fi

conf="${AMITICIA_GATE_LOCK_CONF:-$HOME/.config/amiticia/gate-lock.conf}"

# conf_num <key> <default>: the last `key=<digits>` line of the config, else the default.
conf_num() {
  _v=""
  if [ -f "$conf" ]; then
    _v=$(sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\([0-9][0-9]*\)[[:space:]]*\$/\1/p" "$conf" | tail -n 1)
  fi
  printf '%s' "${_v:-$2}"
}

pool_n=$(conf_num pool 1)
stack_n=$(conf_num stack 0)
floor_mb=$(conf_num floor_mb 0)
pool_mb=$(conf_num pool_mb 2800)
stack_mb=$(conf_num stack_mb 1700)
cgroup_max_mb=$(conf_num cgroup_max_mb 0)
cgroup=""
if [ -f "$conf" ]; then
  cgroup=$(sed -n 's/^[[:space:]]*cgroup[[:space:]]*=[[:space:]]*\(.*[^[:space:]]\)[[:space:]]*$/\1/p' "$conf" | tail -n 1)
fi
[ "$pool_n" -ge 1 ] || pool_n=1

# A class with no lane of its own shares the pool's token.
lane=$class
if [ "$class" = stack ] && [ "$stack_n" -eq 0 ]; then
  [ "$lane_only" = 1 ] && exec "$@"
  lane=pool
fi

# After the lane: a --lane-only leg with no lane of its own never touches the lock dir.
lock_dir="${AMITICIA_HEAVY_LOCK_DIR:-/run/user/$(id -u)}"
if [ ! -d "$lock_dir" ]; then
  if [ -n "${AMITICIA_HEAVY_LOCK_DIR-}" ]; then
    printf '%s: AMITICIA_HEAVY_LOCK_DIR=%s does not exist; refusing to run unlocked; recreate it with sudo systemd-tmpfiles --create /etc/tmpfiles.d/amiticia-heavy.conf (or agent-users apply), or, on a single-user machine, unset it to use /run/user/<uid>\n' \
      "$lock_caller" "$lock_dir" >&2
    exit 2
  fi
  exec "$@"
fi

held="${AMITICIA_GATE_HELD-}"
if [ -n "$held" ]; then
  if [ "$held" = "$lane" ]; then
    # A hook that took the lane for a phase (gate_phase_begin) holds the token in its holder, so
    # the leg is not under gate-lock's nice or OOM score yet: set both here, and tell the leg's own
    # nested calls it is done.
    if [ "${AMITICIA_GATE_PHASE-}" = "$lane" ]; then
      unset AMITICIA_GATE_PHASE
      echo 900 >/proc/self/oom_score_adj 2>/dev/null || :
      if [ "$lane" = pool ] && command -v nice >/dev/null 2>&1; then exec nice -n 10 "$@"; fi
    fi
    exec "$@"
  fi
  echo "gate-lock: refused: this leg holds the $held token and asked for $lane." >&2
  echo "gate-lock: a leg holds one token and never waits for a second, so no deadlock can form." >&2
  echo "gate-lock: run '$*' as a leg of its own." >&2
  exit 3
fi

machine_lock="$lock_dir/amiticia-heavy.lock"
gate_dir="$lock_dir/amiticia-gate"
if [ "$lane" = pool ]; then
  tokens=$pool_n
  need_mb=$pool_mb
else
  tokens=$stack_n
  need_mb=$stack_mb
fi
qdir="$gate_dir/queue-$lane"
mkdir -p "$qdir"

token_path() {
  if [ "$1" = pool ] && [ "$2" -eq 0 ]; then
    printf '%s' "$machine_lock"
  else
    printf '%s/%s.%s' "$gate_dir" "$1" "$2"
  fi
}

owner_of() {
  _o=$(cat "$1.owner" 2>/dev/null) || _o=""
  printf '%s' "${_o:-unknown}"
}

# Milliseconds, cut from whole nanoseconds (never %3N: uutils date misprints it). Whole seconds
# where %N is not 19 digits.
now_ms() {
  _t=$(date +%s%N 2>/dev/null) || _t=""
  case $_t in
  '' | *[!0-9]*) _t=$(($(date +%s) * 1000)) ;;
  ???????????????????*) _t=${_t%??????} ;;
  *) _t=$(($(date +%s) * 1000)) ;;
  esac
  printf '%s' "$_t"
}

# Nanoseconds, 19 digits, so entries sort by name. Whole seconds (ties then fall to the pid)
# where %N is not 19 digits.
now_ns() {
  _t=$(date +%s%N 2>/dev/null) || _t=""
  case $_t in
  '' | *[!0-9]*) _t=$(($(date +%s) * 1000000000)) ;;
  *) [ "${#_t}" -eq 19 ] || _t=$(($(date +%s) * 1000000000)) ;;
  esac
  printf '%s' "$_t"
}

meminfo="${AMITICIA_GATE_MEMINFO:-/proc/meminfo}"
mem_reason=""

# admitted: true when this leg's estimate fits. An unreadable meminfo or cgroup admits: the token
# still serialises the class, which is the rule this check refines.
admitted() {
  mem_reason=""
  if [ "$floor_mb" -gt 0 ]; then
    _kb=$(sed -n 's/^MemAvailable:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$meminfo" 2>/dev/null) || _kb=""
    if [ -n "$_kb" ] && [ $((_kb / 1024)) -lt $((floor_mb + need_mb)) ]; then
      mem_reason="MemAvailable $((_kb / 1024)) MB < floor $floor_mb MB + $lane estimate $need_mb MB"
      return 1
    fi
  fi
  if [ "$cgroup_max_mb" -gt 0 ] && [ -n "$cgroup" ]; then
    _anon=$(sed -n 's/^anon \([0-9][0-9]*\)$/\1/p' "$cgroup/memory.stat" 2>/dev/null) || _anon=""
    if [ -n "$_anon" ] && [ $((_anon / 1048576 + need_mb)) -gt "$cgroup_max_mb" ]; then
      mem_reason="$(basename "$cgroup") anon $((_anon / 1048576)) MB + $lane estimate $need_mb MB > $cgroup_max_mb MB"
      return 1
    fi
  fi
  return 0
}

# legacy_holds_machine: true when the machine lock is held by an old-style whole-hook holder.
# Probed with flock -n (never a wait); a per-leg pool holder's owner line starts with "[".
legacy_holds_machine() {
  exec 8>>"$machine_lock"
  if flock -n 8; then
    exec 8>&-
    return 1
  fi
  exec 8>&-
  case $(owner_of "$machine_lock") in
  "["*) return 1 ;;
  esac
  return 0
}

# entry_live <file>: true while its owner is alive. The owner keeps the file flock'd, so a
# failed non-blocking lock means a live waiter; one that gets the lock means the owner is gone.
entry_live() {
  ( exec 5<"$1" && ! flock -n 5 ) 2>/dev/null
}

# queue_ahead: sets `ahead` to the first live place earlier than mine, empty when mine is the head.
queue_ahead() {
  ahead=""
  for _q in "$qdir"/*; do
    [ -e "$_q" ] || continue
    [ "$_q" = "$entry" ] && return 0
    if entry_live "$_q"; then
      ahead=$_q
      return 0
    fi
    # Dead: skip it. A dead place more than 31 minutes old is swept; a younger unlocked one may be
    # a waiter, short ones 30 minutes back, between creating its place and locking it.
    _k=${_q##*/}
    _k=${_k%%-*}
    case $_k in
    '' | *[!0-9]*) ;;
    *) [ $(($(now_ns) - _k)) -gt 1860000000000 ] && rm -f "$_q" ;;
    esac
  done
  return 0
}

said=""
say() {
  [ "$said" = "$1" ] && return 0
  said=$1
  echo "gate-lock: $2" >&2
}

waiting_for() {
  if [ "$lane" = pool ]; then
    printf 'pool waiting for heavy job: %s' "$(owner_of "$1")"
  else
    printf 'stack waiting for the stack: %s' "$(owner_of "$1")"
  fi
}

poll="${AMITICIA_GATE_POLL_S:-2}"
wait_s="${AMITICIA_GATE_WAIT_S:-2700}"
t0=$(now_ms)
deadline=$(($(date +%s) + wait_s))

# Take a place in the line: a file named by arrival time, flock'd for as long as this process lives
# and holds no token yet, and describing the leg for the one queued behind it.
entry="$qdir/$(($(now_ns) - head_start))-$$"
exec 6>"$entry"
flock 6 || : # waits: another turn's probe may hold the place for a moment
printf '%s\n' "[$lane] $*, pid $$, in $(pwd)" >&6
trap 'rm -f "$entry"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

round=0
got=""
ahead=""
while :; do
  queue_ahead
  if [ -n "$ahead" ]; then
    mem_reason=""
    say "queue:$ahead" "$lane queued behind: $(head -n 1 "$ahead" 2>/dev/null)"
    sleep "$poll"
  elif admitted; then
    i=0
    while [ "$i" -lt "$tokens" ]; do
      tok=$(token_path "$lane" "$i")
      exec 9>>"$tok"
      if flock -n 9; then
        got=$tok
        break
      fi
      exec 9>&-
      i=$((i + 1))
    done
    if [ -z "$got" ]; then
      tok=$(token_path "$lane" $((round % tokens)))
      say "token:$(owner_of "$tok")" "$(waiting_for "$tok")"
      exec 9>>"$tok"
      if flock -w "$poll" 9; then got=$tok; else exec 9>&-; fi
    fi
    if [ -n "$got" ] && [ "$lane" = stack ] && legacy_holds_machine; then
      exec 9>&-
      got=""
      say "legacy" "stack waiting: the whole machine is held by $(owner_of "$machine_lock")"
      sleep "$poll"
    fi
    [ -n "$got" ] && break
  else
    say "memory" "$lane waiting for memory: $mem_reason"
    sleep "$poll"
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    if [ $((wait_s % 60)) -eq 0 ]; then limit="$((wait_s / 60)) min"; else limit="$wait_s s"; fi
    if [ -n "$mem_reason" ]; then
      echo "gate-lock: $lane gave up after $limit waiting for memory: $mem_reason" >&2
    elif [ -n "$ahead" ]; then
      echo "gate-lock: $lane gave up after $limit, still queued behind: $(head -n 1 "$ahead" 2>/dev/null)" >&2
    else
      echo "gate-lock: $lane gave up after $limit, still held by: $(owner_of "$(token_path "$lane" 0)")" >&2
      echo "gate-lock: list holders with: fuser -v $(token_path "$lane" 0)" >&2
    fi
    exit 1
  fi
  round=$((round + 1))
done

# Served: leave the line, and keep neither the place nor its fd for the command.
trap - EXIT INT TERM HUP
rm -f "$entry"
exec 6>&-

if [ -n "${GATE_LOCK_WAITS_FILE-}" ]; then
  _w=$(($(now_ms) - t0))
  printf '%s=%s.%s\n' "$lane" "$((_w / 1000))" "$((_w % 1000 / 100))" >>"$GATE_LOCK_WAITS_FILE" 2>/dev/null || :
fi
echo "[$lane] $*, pid $$, in $(pwd), since $(date +%H:%M:%S)" >"$got.owner"
echo 900 >/proc/self/oom_score_adj 2>/dev/null || :
export AMITICIA_GATE_HELD="$lane"
if [ "$lane" = pool ] && command -v nice >/dev/null 2>&1; then
  exec nice -n 10 "$@"
fi
exec "$@"
