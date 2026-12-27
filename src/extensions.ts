// The registry of tools, commands, providers and hooks, and the extension loader.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_DIR, type Config } from "./config.js";
import { createGeminiProvider } from "./providers/gemini.js";
import { builtinTools } from "./tools.js";
import type { AfterToolCall, BeforeToolCall, CommandSpec, ExtensionAPI, Provider, ToolSpec } from "./types.js";
import { VERSION } from "./version.js";

export const EXTENSIONS_DIR = path.join(CONFIG_DIR, "extensions");

/** Built-in slash commands; extensions can't replace these. */
export const RESERVED_COMMANDS = ["help", "clear", "compact", "model", "auto", "key", "exit", "quit", "extensions"];

const NAME_RE = /^[A-Za-z_][\w.-]{0,63}$/;

export class Registry {
  tools = new Map<string, ToolSpec>();
  commands = new Map<string, CommandSpec>();
  providers = new Map<string, Provider>();
  beforeToolCall: { source: string; fn: BeforeToolCall }[] = [];
  afterToolCall: { source: string; fn: AfterToolCall }[] = [];
  /** Extensions that loaded, and problems found while loading. */
  loaded: { name: string; file: string }[] = [];
  problems: string[] = [];

  addTool(tool: ToolSpec, source: string): void {
    if (!tool || typeof tool.execute !== "function" || !NAME_RE.test(String(tool.name))) {
      this.problems.push(`${source}: a tool needs a valid name and an execute() function.`);
      return;
    }
    if (this.tools.has(tool.name)) {
      this.problems.push(`${source}: a tool called "${tool.name}" already exists (from ${this.tools.get(tool.name)!.source}).`);
      return;
    }
    this.tools.set(tool.name, {
      ...tool,
      description: String(tool.description ?? ""),
      parameters: tool.parameters ?? { type: "object", properties: {} },
      source,
    });
  }

  addCommand(command: CommandSpec, source: string): void {
    const name = String(command?.name ?? "").replace(/^\//, "");
    if (!NAME_RE.test(name) || typeof command.run !== "function") {
      this.problems.push(`${source}: a command needs a valid name and a run() function.`);
      return;
    }
    if (RESERVED_COMMANDS.includes(name) || this.commands.has(name)) {
      this.problems.push(`${source}: the command /${name} already exists.`);
      return;
    }
    this.commands.set(name, { ...command, name, description: String(command.description ?? ""), source });
  }

  addProvider(provider: Provider, source: string): void {
    if (!provider || typeof provider.stream !== "function" || !/^[a-z0-9_-]+$/i.test(String(provider.name))) {
      this.problems.push(`${source}: a provider needs a simple name (letters, digits, - or _) and a stream() function.`);
      return;
    }
    if (this.providers.has(provider.name)) {
      this.problems.push(`${source}: a provider called "${provider.name}" already exists.`);
      return;
    }
    this.providers.set(provider.name, { ...provider, source });
  }

  apiFor(source: string, cwd: string): ExtensionAPI {
    return {
      version: VERSION,
      cwd,
      registerTool: (t) => this.addTool(t, source),
      registerCommand: (c) => this.addCommand(c, source),
      registerProvider: (p) => this.addProvider(p, source),
      on: ((event: string, fn: BeforeToolCall | AfterToolCall) => {
        if (typeof fn !== "function") return this.problems.push(`${source}: on("${event}") needs a function.`);
        if (event === "beforeToolCall") this.beforeToolCall.push({ source, fn: fn as BeforeToolCall });
        else if (event === "afterToolCall") this.afterToolCall.push({ source, fn: fn as AfterToolCall });
        else this.problems.push(`${source}: unknown event "${event}". Use beforeToolCall or afterToolCall.`);
      }) as ExtensionAPI["on"],
    };
  }
}

function extensionFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /\.(m?js)$/.test(f) && !f.startsWith("."))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return []; // no extensions folder yet
  }
}

/** Load every extension: files in ~/.diy-agent/extensions/ plus any passed with --extension. */
export async function loadExtensions(registry: Registry, cwd: string, extra: string[] = []): Promise<void> {
  const files = [...extensionFiles(EXTENSIONS_DIR), ...extra.map((f) => path.resolve(cwd, f))];
  for (const file of files) {
    const name = path.basename(file).replace(/\.m?js$/, "");
    try {
      const mod = (await import(pathToFileURL(file).href)) as { default?: unknown; activate?: unknown };
      const activate = mod.default ?? mod.activate;
      if (typeof activate !== "function") {
        registry.problems.push(`${name}: the file must export a default function, e.g. export default function (api) { ... }`);
        continue;
      }
      await activate(registry.apiFor(name, cwd));
      registry.loaded.push({ name, file });
    } catch (err) {
      registry.problems.push(`${name}: failed to load: ${(err as Error).message}`);
    }
  }
}

/** Built-ins first (Gemini + the four tools), then extensions. */
export async function buildRegistry(config: Config, cwd: string, extra: string[] = [], useExtensions = true): Promise<Registry> {
  const registry = new Registry();
  registry.addProvider(createGeminiProvider(() => config.apiKey), "built-in");
  for (const tool of builtinTools) registry.addTool(tool, "built-in");
  if (useExtensions) await loadExtensions(registry, cwd, extra);
  return registry;
}
