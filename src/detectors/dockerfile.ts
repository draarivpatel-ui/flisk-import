import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path/posix";
import { registerDetector } from "../registry.js";
import type { Candidate, Skip } from "../types.js";

/** Joins `\` continuations and drops comments, keeping the first physical line number of each instruction. */
function instructions(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let pending: { line: number; text: string } | null = null;
  text.split(/\r?\n/).forEach((raw, index) => {
    const trimmed = trimInstructionEdges(raw);
    if (!pending && (trimmed === "" || trimmed.startsWith("#"))) return;
    if (pending && trimmed.startsWith("#")) return;
    const continued = trimmed.endsWith("\\");
    const piece = continued ? trimInstructionEdges(trimmed.slice(0, -1)) : trimmed;
    pending = pending
      ? { line: pending.line, text: trimInstructionEdges(`${pending.text} ${piece}`) }
      : { line: index + 1, text: piece };
    if (!continued) {
      out.push(pending);
      pending = null;
    }
  });
  if (pending) out.push(pending);
  return out;
}

const DEFAULT_SHELL = ["/bin/sh", "-c"];

function isInstructionWhitespace(char: string): boolean {
  return /\s/.test(char);
}

function isArgumentPaddingWhitespace(char: string): boolean {
  return char === "\u0085" || isInstructionWhitespace(char);
}

function trimInstructionEdges(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isArgumentPaddingWhitespace(text[start])) start += 1;
  while (end > start && isArgumentPaddingWhitespace(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

type DockerfileCommand =
  | { form: "exec"; argv: string[] }
  | { form: "shell"; text: string; shell: string[] };

function parseCommand(args: string, shell: string[]): DockerfileCommand {
  if (args.startsWith("[")) {
    try {
      const parsed = JSON.parse(args);
      if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
        return { form: "exec", argv: parsed };
      }
    } catch {
      // not exec form after all: fall through and keep the text
    }
  }
  return { form: "shell", text: args, shell: [...shell] };
}

function shellQuote(arg: string, force = false): string {
  if (!force && /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

function execToString(argv: string[]): string {
  return argv.map((arg) => shellQuote(arg)).join(" ");
}

function commandToString(command: DockerfileCommand): string {
  return command.form === "exec" ? execToString(command.argv) : command.text;
}

function shellCommandToString(
  command: Extract<DockerfileCommand, { form: "shell" }>,
  prefix: string[] = [],
): string {
  return `${execToString([...prefix, ...command.shell])} ${shellQuote(command.text, true)}`;
}

/**
 * Render Docker's documented ENTRYPOINT/CMD combinations as command text. Docker appends CMD
 * to an exec ENTRYPOINT. A shell-form CMD appended this way uses the shell captured at definition
 * time. For shell-form ENTRYPOINT, use the captured shell and omit CMD per the Dockerfile reference.
 */
function combinedCommand(
  entrypoint: DockerfileCommand | undefined,
  cmd: DockerfileCommand | undefined,
): string | undefined {
  if (!entrypoint) {
    const command = cmd ? commandToString(cmd) : undefined;
    return command || undefined;
  }
  if (entrypoint.form === "shell") {
    return entrypoint.text ? shellCommandToString(entrypoint) : undefined;
  }
  if (!cmd) return execToString(entrypoint.argv) || undefined;
  if (cmd.form === "exec") return execToString([...entrypoint.argv, ...cmd.argv]) || undefined;
  return shellCommandToString(cmd, entrypoint.argv);
}

registerDetector({
  id: "dockerfile",
  claim: (relPath) => basename(relPath) === "Dockerfile",
  parse(absPath, relPath) {
    const dir = dirname(relPath) === "." ? "" : dirname(relPath);
    let skips: Skip[] = [];
    // Only the last build stage is the image that runs.
    let ports: number[] = [];
    let entrypoint: DockerfileCommand | undefined;
    let cmd: DockerfileCommand | undefined;
    let cmdSetInStage = false;
    let shell = [...DEFAULT_SHELL];
    type StageConfig = {
      ports: number[];
      entrypoint: DockerfileCommand | undefined;
      cmd: DockerfileCommand | undefined;
      shell: string[];
    };
    const stages = new Map<string, StageConfig>();
    let currentStage: string | undefined;
    const saveStage = () => {
      if (currentStage) {
        stages.set(currentStage, { ports: [...ports], entrypoint, cmd, shell: [...shell] });
      }
    };
    for (const ins of instructions(readFileSync(absPath, "utf8"))) {
      let keywordEnd = 0;
      while (keywordEnd < ins.text.length && !isInstructionWhitespace(ins.text[keywordEnd])) {
        keywordEnd += 1;
      }
      const keyword = ins.text.slice(0, keywordEnd);
      let argsStart = keywordEnd;
      while (argsStart < ins.text.length && isArgumentPaddingWhitespace(ins.text[argsStart])) {
        argsStart += 1;
      }
      const args = ins.text.slice(argsStart);
      const rest = args ? args.split(/\s+/) : [];
      switch (keyword.toUpperCase()) {
        case "FROM": {
          const tokens = rest;
          const reference = tokens.find((token) => !token.startsWith("--"));
          const asIndex = tokens.findIndex((token) => token.toUpperCase() === "AS");
          currentStage = asIndex >= 0 ? tokens[asIndex + 1]?.toLowerCase() : undefined;
          const inherited = reference ? stages.get(reference.toLowerCase()) : undefined;
          ports = inherited ? [...inherited.ports] : [];
          skips = [];
          entrypoint = inherited?.entrypoint;
          cmd = inherited?.cmd;
          cmdSetInStage = false;
          shell = inherited ? [...inherited.shell] : [...DEFAULT_SHELL];
          saveStage();
          break;
        }
        case "EXPOSE":
          for (const token of rest) {
            if (!token) continue;
            const rawPort = token.split("/")[0] ?? "";
            const port = /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN;
            if (Number.isInteger(port) && port > 0 && port < 65536) {
              ports.push(port);
            } else {
              skips.push({
                file: relPath,
                detector: "dockerfile",
                line: ins.line,
                reason: "EXPOSE uses a variable; port not imported",
              });
            }
          }
          break;
        case "SHELL": {
          const parsed = parseCommand(args, shell);
          if (parsed.form === "exec" && parsed.argv.length > 0) shell = [...parsed.argv];
          break;
        }
        case "ENTRYPOINT":
          entrypoint = parseCommand(args, shell);
          if (!cmdSetInStage) cmd = undefined;
          break;
        case "CMD":
          cmd = parseCommand(args, shell);
          cmdSetInStage = true;
          break;
      }
      saveStage();
    }
    const distinct = [...new Set(ports)];
    if (distinct.length > 1) {
      skips.push({
        file: relPath,
        detector: "dockerfile",
        reason: `EXPOSE lists several ports (${distinct.join(", ")}); port not imported`,
      });
    }
    const command = combinedCommand(entrypoint, cmd);
    const candidate: Candidate = {
      kind: "service",
      dir,
      dockerfile: "Dockerfile",
      ...(distinct.length === 1 ? { port: distinct[0] } : {}),
      ...(command ? { command } : {}),
      confidence: "high",
      sources: [{ file: relPath, detector: "dockerfile" }],
    };
    return { candidates: [candidate], skips };
  },
});
