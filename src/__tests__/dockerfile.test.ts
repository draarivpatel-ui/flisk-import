import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../detectors/dockerfile.js";
import { formatPlan } from "../format.js";
import { mergeCandidates } from "../merge.js";
import type { ImportPlan } from "../plan.js";
import { selectDetectors } from "../registry.js";
import { planWrites } from "../write.js";

let root: string;

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), "flisk-import-dockerfile-")), "app");
  mkdirSync(root, { recursive: true });
});

afterEach(() => rmSync(dirname(root), { recursive: true, force: true }));

function parseDockerfile(lines: string[]) {
  const absPath = join(root, "Dockerfile");
  writeFileSync(absPath, lines.join("\n"));
  const [detector] = selectDetectors(["dockerfile"]);
  if (!detector) throw new Error("dockerfile detector not registered");
  return detector.parse(absPath, "Dockerfile");
}

const legacyWhitespaceCases: [string, string][] = [
  ["horizontal tab", "\t"],
  ["vertical tab", "\v"],
  ["form feed", "\f"],
  ["carriage return", "\r"],
  ["nonbreaking space", "\u00a0"],
  ["ogham space mark", "\u1680"],
  ["en quad", "\u2000"],
  ["em quad", "\u2001"],
  ["en space", "\u2002"],
  ["em space", "\u2003"],
  ["three-per-em space", "\u2004"],
  ["four-per-em space", "\u2005"],
  ["six-per-em space", "\u2006"],
  ["figure space", "\u2007"],
  ["punctuation space", "\u2008"],
  ["thin space", "\u2009"],
  ["hair space", "\u200a"],
  ["line separator", "\u2028"],
  ["paragraph separator", "\u2029"],
  ["narrow no-break space", "\u202f"],
  ["medium mathematical space", "\u205f"],
  ["ideographic space", "\u3000"],
  ["zero width no-break space", "\ufeff"],
];

const argumentPaddingWhitespaceCases: [string, string][] = [
  ...legacyWhitespaceCases,
  ["next line", "\u0085"],
];

describe("dockerfile detector", () => {
  it("reports non-numeric EXPOSE in skips and plan output", () => {
    const result = parseDockerfile([
      "FROM node:22-alpine",
      `EXPOSE $${"{PORT}"}`,
      'CMD ["node", "server.js"]',
      "",
    ]);

    expect(result.candidates).toEqual([
      {
        kind: "service",
        dir: "",
        dockerfile: "Dockerfile",
        command: "node server.js",
        confidence: "high",
        sources: [{ file: "Dockerfile", detector: "dockerfile" }],
      },
    ]);
    expect(result.skips).toEqual([
      {
        file: "Dockerfile",
        detector: "dockerfile",
        line: 2,
        reason: "EXPOSE uses a variable; port not imported",
      },
    ]);

    const merged = mergeCandidates(result.candidates, "app");
    const plan: ImportPlan = {
      root,
      services: merged.services,
      skips: [...result.skips, ...merged.skips],
      unsupported: [],
      skippedProcfileProcesses: 0,
      notes: [],
      files: ["Dockerfile"],
    };
    const text = formatPlan(plan, planWrites(plan, false));
    expect(text).toContain("Dockerfile:2 [dockerfile]: EXPOSE uses a variable; port not imported");
  });

  it("imports EXPOSE and CMD when only the final stage defines them", () => {
    const result = parseDockerfile([
      "FROM node:22 AS builder",
      "RUN npm ci && npm run build",
      "FROM node:22-slim",
      "EXPOSE 4000/tcp",
      'CMD ["node", "dist/index.js"]',
      "",
    ]);

    expect(result.skips).toEqual([]);
    expect(result.candidates[0]).toMatchObject({
      port: 4000,
      command: "node dist/index.js",
    });
  });

  it("combines an exec ENTRYPOINT and exec CMD as Docker does", () => {
    const result = parseDockerfile([
      "FROM node:22-alpine",
      'ENTRYPOINT ["node", "--inspect"]',
      'CMD ["server.js", "--port", "4000"]',
      "",
    ]);

    expect(result.candidates[0]?.command).toBe("node --inspect server.js --port 4000");
  });

  it("imports an exec ENTRYPOINT when there is no CMD", () => {
    const result = parseDockerfile(["FROM node:22-alpine", 'ENTRYPOINT ["node", "server.js"]', ""]);

    expect(result.candidates[0]?.command).toBe("node server.js");
  });

  it("imports a shell ENTRYPOINT with and without CMD as Docker runs it", () => {
    const withoutCmd = parseDockerfile(["FROM node:22-alpine", "ENTRYPOINT node server.js", ""]);
    expect(withoutCmd.candidates[0]?.command).toBe("/bin/sh -c 'node server.js'");

    const withCmd = parseDockerfile([
      "FROM node:22-alpine",
      "ENTRYPOINT node --trace-warnings",
      'CMD ["server.js"]',
      "",
    ]);
    expect(withCmd.candidates[0]?.command).toBe("/bin/sh -c 'node --trace-warnings'");
  });

  it.each([
    { name: "without CMD", cmd: [] },
    { name: "with CMD", cmd: ['CMD ["ignored"]'] },
  ])("keeps the shell captured when ENTRYPOINT is defined $name", ({ cmd }) => {
    const result = parseDockerfile([
      "FROM node:22-alpine",
      'SHELL ["/bin/bash", "-c"]',
      "ENTRYPOINT echo hello",
      'SHELL ["/bin/sh", "-c"]',
      ...cmd,
      "",
    ]);

    expect(result.candidates[0]?.command).toBe("/bin/bash -c 'echo hello'");
  });

  it("keeps an inherited shell ENTRYPOINT's interpreter when a child stage changes SHELL", () => {
    const result = parseDockerfile([
      "FROM node:22-alpine AS base",
      'SHELL ["/bin/bash", "-c"]',
      "ENTRYPOINT echo hello",
      "FROM base",
      'SHELL ["/bin/sh", "-c"]',
      "CMD echo ignored",
      "",
    ]);

    expect(result.candidates[0]?.command).toBe("/bin/bash -c 'echo hello'");
  });

  it("keeps a shell CMD as written when there is no ENTRYPOINT", () => {
    const result = parseDockerfile(["FROM node:22-alpine", "CMD node server.js --watch", ""]);

    expect(result.candidates[0]?.command).toBe("node server.js --watch");
  });

  it.each(legacyWhitespaceCases)(
    "recognizes %s between an instruction keyword and its arguments",
    (_name, separator) => {
      const result = parseDockerfile(["FROM node:22-alpine", `CMD${separator}node server.js`, ""]);

      expect(result.candidates[0]?.command).toBe("node server.js");
    },
  );

  it.each(argumentPaddingWhitespaceCases)(
    "recognizes %s after an ASCII separator before an exec-form CMD",
    (_name, padding) => {
      const result = parseDockerfile([
        "FROM node:22-alpine",
        `CMD ${padding}["node", "server.js"]`,
        "",
      ]);

      expect(result.candidates[0]?.command).toBe("node server.js");
    },
  );

  it.each([
    ["leading edge", '\u0085CMD ["node", "server.js"]'],
    ["trailing edge", 'CMD ["node", "server.js"]\u0085'],
    ["outer edges", '\u0085CMD ["node", "server.js"]\u0085'],
  ])("trims U+0085 at the %s", (_name, instruction) => {
    const result = parseDockerfile(["FROM node:22-alpine", instruction, ""]);

    expect(result.candidates[0]?.command).toBe("node server.js");
  });

  it("does not treat U+0085 alone as a keyword separator", () => {
    const result = parseDockerfile(["FROM node:22-alpine", 'CMD\u0085["node", "server.js"]', ""]);

    expect(result.candidates[0]?.command).toBeUndefined();
  });

  it.each([
    {
      name: "uses the default shell",
      lines: ["FROM node:22-alpine", 'ENTRYPOINT ["node"]', "CMD server.js --watch"],
      command: "node /bin/sh -c 'server.js --watch'",
    },
    {
      name: "uses the active SHELL",
      lines: [
        "FROM node:22-alpine",
        'SHELL ["/bin/bash", "-c"]',
        'ENTRYPOINT ["node"]',
        "CMD echo hi",
      ],
      command: "node /bin/bash -c 'echo hi'",
    },
    {
      name: "keeps the shell captured at CMD definition",
      lines: [
        "FROM node:22-alpine",
        'SHELL ["/bin/bash", "-c"]',
        "CMD echo hi",
        'SHELL ["/bin/sh", "-c"]',
        'ENTRYPOINT ["node"]',
      ],
      command: "node /bin/bash -c 'echo hi'",
    },
    {
      name: "keeps the shell captured by an inherited CMD",
      lines: [
        "FROM node:22-alpine AS base",
        'SHELL ["/bin/bash", "-c"]',
        'ENTRYPOINT ["node"]',
        "CMD echo hi",
        "FROM base",
      ],
      command: "node /bin/bash -c 'echo hi'",
    },
    {
      name: "uses the inherited SHELL for a new CMD",
      lines: [
        "FROM node:22-alpine AS base",
        'SHELL ["/bin/bash", "-c"]',
        "FROM base",
        'ENTRYPOINT ["node"]',
        "CMD echo hi",
      ],
      command: "node /bin/bash -c 'echo hi'",
    },
  ])("shell CMD with exec ENTRYPOINT $name", ({ lines, command }) => {
    const result = parseDockerfile([...lines, ""]);

    expect(result.candidates[0]?.command).toBe(command);
  });

  it("quotes exec arguments so Docker argument boundaries survive spaces and shell metacharacters", () => {
    const result = parseDockerfile([
      "FROM node:22-alpine",
      'ENTRYPOINT ["node"]',
      'CMD ["my app.js", "echo hi; rm -rf /", "it\'s", "plain"]',
      "",
    ]);

    expect(result.candidates[0]?.command).toBe(
      "node 'my app.js' 'echo hi; rm -rf /' 'it'\\''s' plain",
    );
  });

  it("keeps whitespace inside quoted shell instructions as written", () => {
    const result = parseDockerfile(["FROM node:22-alpine", "ENTRYPOINT printf '%s'  'a  b'", ""]);

    expect(result.candidates[0]?.command).toBe("/bin/sh -c 'printf '\\''%s'\\''  '\\''a  b'\\'''");
  });

  it("inherits image configuration from a named stage and clears it for an unrelated image", () => {
    const inherited = parseDockerfile([
      "FROM node:22-alpine AS base",
      'ENTRYPOINT ["node"]',
      'CMD ["my app.js"]',
      "EXPOSE 4000",
      "FROM base",
      "",
    ]);
    expect(inherited.candidates[0]).toMatchObject({
      port: 4000,
      command: "node 'my app.js'",
    });

    const mixedCase = parseDockerfile([
      "FROM node:22-alpine AS Base",
      'ENTRYPOINT ["node"]',
      'CMD ["my app.js"]',
      "EXPOSE 4000",
      "FROM base",
      "",
    ]);
    expect(mixedCase.candidates[0]).toMatchObject({
      port: 4000,
      command: "node 'my app.js'",
    });

    const cleared = parseDockerfile([
      "FROM node:22-alpine AS base",
      'ENTRYPOINT ["node"]',
      'CMD ["my app.js"]',
      "EXPOSE 4000",
      "FROM nginx",
      "",
    ]);
    expect(cleared.candidates[0]?.command).toBeUndefined();
    expect(cleared.candidates[0]?.port).toBeUndefined();
  });

  it("clears inherited CMD when a stage overrides ENTRYPOINT", () => {
    const result = parseDockerfile([
      "FROM alpine AS base",
      'CMD ["old"]',
      "FROM base AS child",
      'ENTRYPOINT ["echo"]',
      "FROM child",
      "",
    ]);

    expect(result.candidates[0]?.command).toBe("echo");
  });

  it.each([true, false])(
    "keeps a current-stage CMD when it comes before ENTRYPOINT %s",
    (cmdFirst) => {
      const cmd = 'CMD ["new value"]';
      const entrypoint = 'ENTRYPOINT ["echo"]';
      const result = parseDockerfile([
        "FROM alpine AS base",
        'CMD ["old"]',
        "FROM base",
        ...(cmdFirst ? [cmd, entrypoint] : [entrypoint, cmd]),
        "",
      ]);

      expect(result.candidates[0]?.command).toBe("echo 'new value'");
    },
  );

  it("resets ENTRYPOINT on each FROM so an earlier stage is not prepended", () => {
    const result = parseDockerfile([
      "FROM node:22 AS builder",
      'ENTRYPOINT ["npm", "run", "build"]',
      "FROM node:22-slim",
      'CMD ["node", "dist/index.js"]',
      "",
    ]);

    expect(result.candidates[0]?.command).toBe("node dist/index.js");
  });

  it("resets ports, command, and skips on each FROM so earlier stages do not leak into the final stage", () => {
    const overridden = parseDockerfile([
      "FROM node:22 AS builder",
      "EXPOSE 3000",
      `EXPOSE $${"{BUILD_PORT}"}`,
      'CMD ["npm", "run", "build"]',
      "FROM node:22-slim",
      "EXPOSE 4000/tcp",
      'CMD ["node", "dist/index.js"]',
      "",
    ]);
    expect(overridden.skips).toEqual([]);
    expect(overridden.candidates[0]).toMatchObject({
      port: 4000,
      command: "node dist/index.js",
    });

    const cleared = parseDockerfile([
      "FROM node:22 AS builder",
      "EXPOSE 3000",
      'ENTRYPOINT ["npm", "run", "build"]',
      'CMD ["npm", "run", "build"]',
      "FROM nginx:alpine",
      "",
    ]);
    expect(cleared.skips).toEqual([]);
    expect(cleared.candidates[0]?.port).toBeUndefined();
    expect(cleared.candidates[0]?.command).toBeUndefined();
  });
});
