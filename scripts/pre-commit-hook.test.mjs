// Runs the real .husky/pre-commit through real commits. Only `pnpm` and `node` are stubs that log
// what the hook asked for, and the line script just runs its command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIRST = ["pnpm exec lint-staged", "pnpm exec tsc --noEmit"];

function repo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pre-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  const calls = path.join(dir, "calls");
  const failOn = path.join(dir, "fail-on");
  const turns = path.join(dir, "turns");
  const write = (file, text, mode) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text, { mode });
  };
  for (const name of ["pnpm", "node"])
    write(
      `bin/${name}`,
      `#!/bin/sh\nline="${name}"\nfor a in "$@"; do line="$line $a"; done\nprintf '%s\\n' "$line" >> "${calls}"\n` +
        `if [ -f "${failOn}" ] && [ "$(cat "${failOn}")" = "$line" ]; then exit 3; fi\n`,
      0o755,
    );
  write(
    "work/scripts/gate-lock.sh",
    `echo "$1 \${AMITICIA_GATE_SHORT:+short}" >> "${turns}"\nshift\nexec "$@"\n`,
  );
  mkdirSync(path.join(work, "scripts/lib"), { recursive: true });
  copyFileSync(
    path.join(root, "scripts/lib/worktree-lock.sh"),
    path.join(work, "scripts/lib/worktree-lock.sh"),
  );
  mkdirSync(path.join(dir, "hooks"));

  // AMITICIA_GATE_SHORT is the hook's to set, per leg; an inherited one would mark every turn short.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("GIT_") && key !== "AMITICIA_GATE_SHORT",
    ),
  );
  Object.assign(env, {
    PATH: `${dir}/bin:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  const run = (...args) => spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
  const git = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "core.hooksPath", path.join(dir, "hooks"));
  git("add", "-A");
  git("commit", "-qm", "start");
  // Installed after the first commit, so only the commits under test run it.
  copyFileSync(path.join(root, ".husky/pre-commit"), path.join(dir, "hooks/pre-commit"));
  spawnSync("chmod", ["+x", path.join(dir, "hooks/pre-commit")]);

  return {
    git,
    write: (file, text = "x\n") => write(`work/${file}`, text),
    failOn: (line) => writeFileSync(failOn, line),
    useRealNode: () => write("bin/node", `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, 0o755),
    turns: () => readFileSync(turns, "utf8").trim().split("\n"),
    commit() {
      rmSync(calls, { force: true });
      git("add", "-A");
      const r = run("commit", "-qm", "change");
      const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
      return { status: r.status, lines, output: r.stdout + r.stderr };
    },
  };
}

test("a commit runs only its staged tests", (t) => {
  const r = repo(t);
  for (const file of [
    "src/a.ts",
    "src/__tests__/a.test.ts",
    "scripts/c.test.mjs",
    "scripts/lib/d.test.mjs",
  ])
    r.write(file);
  const { status, lines, output } = r.commit();
  assert.equal(status, 0, output);
  assert.deepEqual(lines, [
    ...FIRST,
    "pnpm exec vitest run --passWithNoTests src/__tests__/a.test.ts",
    "node --test scripts/c.test.mjs scripts/lib/d.test.mjs",
  ]);
  // Every heavy leg takes a short turn in the machine's line.
  assert.deepEqual(r.turns(), ["pool short", "pool short", "pool short"]);
});

test("a test file with a bracket or a dollar in its name runs", (t) => {
  const r = repo(t);
  r.write("src/__tests__/b[id].test.ts");
  r.write("src/__tests__/$x y.test.ts");
  const { lines } = r.commit();
  assert.deepEqual(lines.slice(2), [
    "pnpm exec vitest run --passWithNoTests src/__tests__/$x y.test.ts src/__tests__/b[id].test.ts",
  ]);
});

test("a commit with no staged test runs none", (t) => {
  const r = repo(t);
  r.write("src/__tests__/a.ts");
  r.write("e2e/a.e2e.test.ts");
  assert.deepEqual(r.commit().lines, FIRST);
});

test("a deleted test file is not run", (t) => {
  const r = repo(t);
  r.write("src/__tests__/a.test.ts");
  r.commit();
  r.git("rm", "-q", "src/__tests__/a.test.ts");
  r.write("src/__tests__/b.ts");
  assert.deepEqual(r.commit().lines, FIRST);
});

test("a red script test with brackets in its name stops the commit", (t) => {
  const r = repo(t);
  r.useRealNode();
  r.write("scripts/a[id].test.mjs", 'throw new Error("red");\n');
  assert.notEqual(r.commit().status, 0);
});

test("a red staged test stops the commit", (t) => {
  const r = repo(t);
  r.write("scripts/c.test.mjs");
  r.failOn("node --test scripts/c.test.mjs");
  assert.notEqual(r.commit().status, 0);
});
