import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { exec } from "node:child_process";
import path from "node:path";
import type { ToolResult, ToolSpec } from "./types.js";

/** The built-in tool menu. Descriptions tell the model when to use each one. */
const declarations: { name: string; description: string; parametersJsonSchema: Record<string, unknown> }[] = [
  {
    name: "read_file",
    description: "Read a text file and return its contents. Always read a file before editing it.",
    parametersJsonSchema: {
      type: "object",
      properties: { path: { type: "string", description: "File path, relative to the working directory or absolute" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Create a new file, or completely replace an existing file's contents. Creates missing folders.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path" },
        content: { type: "string", description: "The full new contents of the file" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace one exact occurrence of old_text with new_text in a file. old_text must match exactly once, including whitespace; include surrounding lines to make it unique.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string", description: "Exact text to find (must occur exactly once)" },
        new_text: { type: "string", description: "Replacement text" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "bash",
    description:
      "Run a shell command in the working directory and return its output and exit code. Non-interactive, 2-minute timeout. Use for ls, find, grep, git, installing packages, building and running tests. Don't start servers or watchers that never exit.",
    parametersJsonSchema: {
      type: "object",
      properties: { command: { type: "string", description: "The shell command to run" } },
      required: ["command"],
    },
  },
];

const MAX_OUTPUT_CHARS = 30_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const BASH_TIMEOUT_MS = 120_000;

export function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const head = text.slice(0, MAX_OUTPUT_CHARS * 0.7);
  const tail = text.slice(-MAX_OUTPUT_CHARS * 0.3);
  return `${head}\n\n[... ${text.length - MAX_OUTPUT_CHARS} characters cut ...]\n\n${tail}`;
}

export function resolvePath(cwd: string, p: unknown): string {
  return path.resolve(cwd, String(p ?? ""));
}

export function isInside(cwd: string, target: string): boolean {
  const rel = path.relative(cwd, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Which calls need a yes from the user (unless auto-approve is on). */
export function needsApproval(name: string, args: Record<string, unknown>, cwd: string): boolean {
  if (name === "bash") return true;
  if (name === "write_file" || name === "edit_file") return !isInside(cwd, resolvePath(cwd, args.path));
  return false;
}

const lineCount = (s: string) => (s.length === 0 ? 0 : s.split("\n").length);

function runBash(command: string, cwd: string, signal: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = exec(
      command,
      { cwd, timeout: BASH_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, signal, env: { ...process.env, CI: "1" } },
      (err, stdout, stderr) => {
        let out = String(stdout ?? "");
        if (stderr) out += (out ? "\n" : "") + `[stderr]\n${stderr}`;
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
          if (e.name === "AbortError" || signal.aborted) {
            resolve({ ok: false, output: `${out}\n[interrupted by the user]`.trim() });
            return;
          }
          if (e.killed && e.signal === "SIGTERM") {
            resolve({ ok: false, output: `${out}\n[timed out after ${BASH_TIMEOUT_MS / 1000}s and was stopped]`.trim() });
            return;
          }
          resolve({ ok: false, output: truncate(`${out}\n[exit code ${e.code ?? 1}]`.trim()) });
          return;
        }
        resolve({ ok: true, output: truncate(out.trim() || "(no output)") });
      },
    );
    // No one can type into the command, so close its input straight away.
    child.stdin?.end();
  });
}

/** Actually run a built-in tool on this machine. Never throws: errors come back as text for the model. */
async function runBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  ctx: { cwd: string; signal: AbortSignal },
): Promise<ToolResult> {
  try {
    switch (name) {
      case "read_file": {
        const file = resolvePath(ctx.cwd, args.path);
        const info = await stat(file);
        if (info.isDirectory()) return { ok: false, output: `Error: ${args.path} is a folder. Use bash with ls to list it.` };
        if (info.size > MAX_READ_BYTES) return { ok: false, output: `Error: file is ${info.size} bytes, too large to read whole. Use bash (head, sed -n, grep) to read parts.` };
        const text = await readFile(file, "utf8");
        if (text.includes("\u0000")) return { ok: false, output: "Error: this looks like a binary file." };
        return { ok: true, output: truncate(text) };
      }
      case "write_file": {
        const file = resolvePath(ctx.cwd, args.path);
        const content = String(args.content ?? "");
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
        return { ok: true, output: `Wrote ${lineCount(content)} lines to ${args.path}` };
      }
      case "edit_file": {
        const file = resolvePath(ctx.cwd, args.path);
        const oldText = String(args.old_text ?? "");
        const newText = String(args.new_text ?? "");
        if (!oldText) return { ok: false, output: "Error: old_text is empty. Use write_file to create or replace a whole file." };
        const text = await readFile(file, "utf8");
        const count = text.split(oldText).length - 1;
        if (count === 0) return { ok: false, output: "Error: old_text was not found. Read the file again and copy the text exactly, including whitespace." };
        if (count > 1) return { ok: false, output: `Error: old_text appears ${count} times. Include more surrounding lines so it matches exactly once.` };
        await writeFile(file, text.replace(oldText, () => newText));
        return { ok: true, output: `Edited ${args.path} (-${lineCount(oldText)} +${lineCount(newText)} lines)` };
      }
      case "bash":
        return await runBash(String(args.command ?? ""), ctx.cwd, ctx.signal);
      default:
        return { ok: false, output: `Error: unknown tool "${name}".` };
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") return { ok: false, output: `Error: ${args.path ?? "file"} does not exist.` };
    return { ok: false, output: `Error: ${e.message}` };
  }
}

/** The four built-in tools, in the same shape extensions use. */
export const builtinTools: ToolSpec[] = declarations.map((d) => ({
  name: d.name,
  description: d.description,
  parameters: d.parametersJsonSchema,
  needsApproval: (args: Record<string, unknown>, cwd: string) => needsApproval(d.name, args, cwd),
  execute: (args: Record<string, unknown>, ctx: { cwd: string; signal: AbortSignal }): Promise<ToolResult> => runBuiltinTool(d.name, args, ctx),
  source: "built-in",
}));
