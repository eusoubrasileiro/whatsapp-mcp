// Runs the real .husky/pre-push through real pushes. Only `pnpm` and `node` are stubs that log what
// the hook asked for, and the line script just runs its command.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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

function repo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pre-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  const calls = path.join(dir, "calls");
  const failOn = path.join(dir, "fail-on");
  for (const d of ["bin", "hooks", "work/scripts/lib"])
    mkdirSync(path.join(dir, d), { recursive: true });
  for (const name of ["pnpm", "node"])
    writeFileSync(
      path.join(dir, "bin", name),
      `#!/bin/sh\necho "${name} $*" >> "${calls}"\n` +
        `if [ -f "${failOn}" ] && [ "$(cat "${failOn}")" = "${name} $*" ]; then exit 3; fi\n`,
      { mode: 0o755 },
    );
  writeFileSync(path.join(work, "scripts/gate-lock.sh"), 'shift\nexec "$@"\n');
  copyFileSync(
    path.join(root, "scripts/lib/worktree-lock.sh"),
    path.join(work, "scripts/lib/worktree-lock.sh"),
  );

  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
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
  copyFileSync(path.join(root, ".husky/pre-push"), path.join(dir, "hooks/pre-push"));
  chmodSync(path.join(dir, "hooks/pre-push"), 0o755);

  return {
    git,
    write: (file) => writeFileSync(path.join(work, file), "x\n"),
    failOn: (line) => writeFileSync(failOn, line),
    allowAll: () => rmSync(failOn, { force: true }),
    // Each push goes to a new empty remote, as one that never reached GitHub would.
    push(name) {
      rmSync(calls, { force: true });
      const remote = path.join(dir, name);
      git("init", "-q", "--bare", remote);
      const r = run("push", "-q", remote, "main");
      const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
      return { status: r.status, lines, output: r.stdout + r.stderr };
    },
  };
}

test("a commit that passed every check is sent again without them; a new one is not", (t) => {
  const r = repo(t);
  const first = r.push("a.git");
  assert.equal(first.status, 0, first.output);
  assert.ok(first.lines.includes("pnpm test:coverage"));
  assert.ok(first.lines.includes("node scripts/security-review.mjs"));
  assert.deepEqual(r.push("b.git").lines, []);
  r.git("commit", "-q", "--allow-empty", "-m", "next");
  assert.ok(r.push("c.git").lines.includes("pnpm test:coverage"));
});

test("a refused push is checked again", (t) => {
  const r = repo(t);
  r.failOn("node scripts/security-review.mjs");
  assert.notEqual(r.push("a.git").status, 0);
  r.allowAll();
  assert.ok(r.push("b.git").lines.includes("node scripts/security-review.mjs"));
});

test("a pass with uncommitted files does not count for the commit", (t) => {
  const r = repo(t);
  r.write("loose.txt");
  assert.equal(r.push("a.git").status, 0);
  assert.ok(r.push("b.git").lines.includes("pnpm test:coverage"));
});
