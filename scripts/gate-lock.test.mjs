// The lock script is WaHub's (scripts/gate-lock.sh there, with its full test suite). These tests
// cover what this repository relies on: the hooks lock every heavy leg, and only those.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = path.join(root, "scripts/gate-lock.sh");

function lockEnv(dir) {
  const env = {
    ...process.env,
    AMITICIA_HEAVY_LOCK_DIR: dir,
    AMITICIA_GATE_LOCK_CONF: "/dev/null",
  };
  for (const k of ["CI", "AMITICIA_HEAVY_LOCK", "AMITICIA_GATE_HELD", "AMITICIA_GATE_PHASE"])
    delete env[k];
  return env;
}

function tempLockDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("every heavy leg of the hooks takes its own token, and the hook-wide lock is off", () => {
  assert.ok(existsSync(path.join(root, ".husky/per-leg-locks")));
  const legs = (hook) =>
    readFileSync(path.join(root, ".husky", hook), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) =>
          /^(AMITICIA_GATE_SHORT=1 )?(sh |pnpm |node )/.test(l) &&
          /tsc|test:coverage|test:e2e|mutation-gate/.test(l),
      );
  assert.deepEqual(legs("pre-commit"), [
    "AMITICIA_GATE_SHORT=1 sh scripts/gate-lock.sh pool pnpm exec tsc --noEmit",
  ]);
  assert.deepEqual(legs("pre-push"), [
    "sh scripts/gate-lock.sh pool pnpm exec tsc --noEmit",
    "sh scripts/gate-lock.sh pool pnpm test:coverage",
    "sh scripts/gate-lock.sh pool pnpm test:e2e",
    "sh scripts/gate-lock.sh pool node scripts/mutation-gate.mjs",
  ]);
});

test("a leg's exit status reaches the hook, so a red leg still stops the push", (t) => {
  const env = lockEnv(tempLockDir(t));
  assert.equal(spawnSync("sh", [lock, "pool", "sh", "-c", "exit 7"], { env }).status, 7);
});

// Each script writes its marks while it holds the lock, so the order never depends on this process.
function markedRun(command, args, options, log, name, seconds) {
  const script = `echo "${name} in" >> "${log}"; sleep ${seconds}; echo "${name} out" >> "${log}"`;
  return new Promise((resolve) => {
    spawn(command, [...args, "sh", "-c", script], options).on("close", resolve);
  });
}

async function assertOneAtATime(log, run) {
  let firstEnded = false;
  const first = run("first", 1).finally(() => {
    firstEnded = true;
  });
  while (!existsSync(log)) {
    assert.ok(!firstEnded, "the first script ended without ever holding the lock");
    await new Promise((r) => setTimeout(r, 20));
  }
  await Promise.all([first, run("second", 0)]);
  const marks = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(marks, ["first in", "first out", "second in", "second out"]);
}

test("a second heavy leg waits for the first", async (t) => {
  const dir = tempLockDir(t);
  const log = path.join(dir, "log");
  await assertOneAtATime(log, (name, seconds) =>
    markedRun("sh", [lock, "pool"], { env: lockEnv(dir) }, log, name, seconds),
  );
});

test("a second commit or push in the same worktree waits for the first", async (t) => {
  for (const hook of ["pre-commit", "pre-push"])
    assert.match(
      readFileSync(path.join(root, ".husky", hook), "utf8"),
      /^\. scripts\/lib\/worktree-lock\.sh$/m,
    );
  const dir = tempLockDir(t);
  const log = path.join(dir, "log");
  const hook = ["-ec", `. "${path.join(root, "scripts/lib/worktree-lock.sh")}"; "$@"`, "hook"];
  const env = lockEnv(dir);
  // A git hook exports GIT_DIR, which would point `git init` at the real repository.
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  assert.equal(spawnSync("git", ["init", "-q", dir], { env }).status, 0);
  await assertOneAtATime(log, (name, seconds) =>
    markedRun("sh", hook, { cwd: dir, env }, log, name, seconds),
  );
});
