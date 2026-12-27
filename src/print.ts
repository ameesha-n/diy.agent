import { Agent } from "./agent.js";
import type { Config } from "./config.js";

const gray = (s: string) => `\x1b[90m${s}\x1b[39m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[39m`;
const red = (s: string) => `\x1b[31m${s}\x1b[39m`;

/** Non-interactive mode: run one task, stream the answer to stdout, progress to stderr. */
export async function runPrint(task: string, config: Config, cwd: string): Promise<number> {
  if (!config.apiKey) {
    console.error(red("No Gemini API key found."));
    console.error("Run diy.agent once to set one up, or set the GEMINI_API_KEY environment variable.");
    return 1;
  }
  const agent = new Agent({ apiKey: config.apiKey, model: config.model, fallbackModel: config.fallbackModel, cwd, autoApprove: true });
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());

  const result = await agent.run(
    task,
    {
      onEvent(e) {
        if (e.type === "text") process.stdout.write(e.delta);
        else if (e.type === "tool_start") process.stderr.write(gray(`\n● ${e.name} ${String(e.args.command ?? e.args.path ?? "")}\n`));
        else if (e.type === "tool_end" && !e.ok) process.stderr.write(red(`  ✗ ${e.output.split("\n")[0]}\n`));
        else if (e.type === "retry") process.stderr.write(yellow(`\n${e.reason} Retrying in ${e.waitSec}s (attempt ${e.attempt + 1} of ${e.maxAttempts})\n`));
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
