import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** The old package and the old sibling checkout: the server's copy lives in src/baileys/. */
const FORBIDDEN = ["@amiticia/baileys-client", "../baileys-client"];

/** Both name the old package on purpose: the hub's test forbids it, this one looks for it. */
const EXCEPTIONS = ["src/__tests__/hub-imports.test.ts", "src/__tests__/one-repository.test.ts"];

const MANIFESTS = [
  "package.json",
  "pnpm-lock.yaml",
  "knip.json",
  "Dockerfile",
  "docker-compose.dev.yaml",
  ".github/workflows/ci.yml",
];

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath, entry.name)));
}

const e2eRootSpecs = fs
  .readdirSync(path.join(ROOT, "e2e"))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => path.join("e2e", name));

const files = [
  ...filesUnder("src"),
  ...e2eRootSpecs,
  ...filesUnder("e2e/support"),
  ...filesUnder("scripts"),
  ...MANIFESTS,
];

describe("one repository", () => {
  it("looks at the sources, the tests and the manifests", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "src/whatsapp.ts",
        "src/baileys/index.ts",
        "scripts/smoke-backup.sh",
      ]),
    );
    expect(e2eRootSpecs.length).toBeGreaterThan(0);
  });

  it("names neither the old package nor the sibling checkout", () => {
    const offenders = files
      .filter((file) => !EXCEPTIONS.includes(file))
      .filter((file) => {
        const text = fs.readFileSync(path.join(ROOT, file), "utf8");
        return FORBIDDEN.some((name) => text.includes(name));
      });

    expect(offenders).toEqual([]);
  });
});
