import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPlan } from "../plan.js";
import { applyWrites, planWrites } from "../write.js";

/** The file mode at the moment each write that carries the secret starts. */
const modesAtSecretWrite = vi.hoisted((): number[] => []);

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      const [target, data] = args;
      if (String(data).includes("POSTGRES_PASSWORD=hunter2")) {
        const stat = typeof target === "number" ? fs.fstatSync(target) : fs.statSync(target);
        modesAtSecretWrite.push(stat.mode & 0o777);
      }
      fs.writeFileSync(...args);
    },
  };
});

let root: string;
let umask: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flisk-import-mode-"));
  modesAtSecretWrite.length = 0;
  // A permissive umask, so a file written without a mode would be world-readable.
  umask = process.umask(0o022);
});

afterEach(() => {
  process.umask(umask);
  rmSync(root, { recursive: true, force: true });
});

const targets = [
  { file: ".env", tracked: false, gitignore: "" },
  { file: ".env.local", tracked: true, gitignore: ".env.local\n" },
  { file: ".flisk/.env.import", tracked: true, gitignore: "" },
];

/** A repo whose import writes its secret to `target.file`. */
function plan(target: (typeof targets)[number]) {
  writeFileSync(
    join(root, "compose.yaml"),
    "services:\n  db:\n    image: postgres:18\n    environment:\n      POSTGRES_PASSWORD: hunter2\n",
  );
  writeFileSync(join(root, ".gitignore"), target.gitignore);
  execFileSync("git", ["init", "-q"], { cwd: root });
  if (target.tracked) {
    writeFileSync(join(root, ".env"), "APP_ENV=dev\n");
    execFileSync("git", ["add", ".env"], { cwd: root });
  }
  const writes = planWrites(buildPlan(root), false);
  expect(writes.env.path).toBe(join(root, target.file));
  return writes;
}

function existingFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "KEPT=1");
  chmodSync(path, 0o644);
}

const mode = (path: string) => statSync(path).mode & 0o777;

// POSIX only: Windows does not expose permission bits, so these assertions cannot hold there.
describe.skipIf(process.platform === "win32")("the env file with the secrets is 0600", () => {
  describe.each(targets)("$file", (target) => {
    it("is created 0600, before the secret is written", () => {
      const writes = plan(target);
      applyWrites(writes);
      expect(modesAtSecretWrite).toEqual([0o600]);
      expect(mode(writes.env.path)).toBe(0o600);
    });

    it("is tightened from 0644 before the secret is appended", () => {
      existingFile(join(root, target.file));
      applyWrites(plan(target));
      expect(modesAtSecretWrite).toEqual([0o600]);
      expect(mode(join(root, target.file))).toBe(0o600);
      expect(readFileSync(join(root, target.file), "utf8")).toBe(
        "KEPT=1\n# From docker-compose.yml (flisk import)\nPOSTGRES_PASSWORD=hunter2\n",
      );
    });

    it.each([false, true])("stays 0600 when a later step fails (existing: %s)", (existing) => {
      if (existing) existingFile(join(root, target.file));
      const writes = plan(target);
      // A directory in place of .gitignore makes the step after the env write throw. The plan for an already ignored
      // .env.local has no such step, so one is added.
      writes.env.gitignore ??= target.file;
      rmSync(join(root, ".gitignore"));
      mkdirSync(join(root, ".gitignore"));
      expect(() => applyWrites(writes)).toThrow(/EISDIR/);
      expect(readFileSync(writes.env.path, "utf8")).toContain("hunter2");
      expect(mode(writes.env.path)).toBe(0o600);
    });
  });
});
