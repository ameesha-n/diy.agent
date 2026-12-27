import { Agent } from "./agent.js";
import type { Config } from "./config.js";
import type { Registry } from "./extensions.js";

const gray = (s: string) => `\x1b[90m${s}\x1b[39m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[39m`;
const red = (s: string) => `\x1b[31m${s}\x1b[39m`;

function summarise(args: Record<string, unknown>): string {
  if (typeof args.command === "string") return args.command;
  if (typeof args.path === "string") return args.path;
  const text = Object.entries(args).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
  return text.length > 100 ? text.slice(0, 100) + "…" : text;
}

/** Non-interactive mode: run one task, stream the answer to stdout, progress to stderr. */
export async function runPrint(task: string, config: Config, registry: Registry, cwd: string): Promise<number> {
  for (const problem of registry.problems) console.error(yellow(`Extension problem: ${problem}`));
  if (!config.apiKey && !config.model.includes("/")) {
    console.error(red("No Gemini API key found."));
    console.error("Run diy.agent once to set one up, or set the GEMINI_API_KEY environment variable.");
    return 1;
  }
  const agent = new Agent({ registry, model: config.model, fallbackModel: config.fallbackModel, cwd, autoApprove: true });
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());

  const result = await agent.run(
    task,
    {
      onEvent(e) {
        if (e.type === "text") process.stdout.write(e.delta);
        else if (e.type === "tool_start") process.stderr.write(gray(`\n● ${e.name} ${summarise(e.args)}\n`));
        else if (e.type === "tool_end" && !e.ok) process.stderr.write(red(`  ✗ ${e.output.split("\n")[0]}\n`));
        else if (e.type === "retry") process.stderr.write(yellow(`\n${e.reason} Retrying in ${e.waitSec}s (attempt ${e.attempt + 1} of ${e.maxAttempts})\n`));
        else if (e.type === "warn") process.stderr.write(yellow(`\n${e.text}\n`));
        else if (e.type === "model_switch") process.stderr.write(yellow(`\n${e.reason} Switched from ${e.from} to ${e.to}.\n`));
      },
      // Print mode is for automation, so tools run without asking.
      approve: async () => "yes",
    },
    controller.signal,
  );
  process.stdout.write("\n");

  if (result.status === "error") {
    console.error(red(`✗ ${result.error.title}`));
    if (result.error.hint) console.error(result.error.hint);
    return 1;
  }
  if (result.status === "aborted") {
    console.error(yellow("Interrupted."));
    return 130;
  }
  if (result.status === "max_turns") {
    console.error(yellow("Stopped after 100 steps."));
    return 1;
  }
  return 0;
}
