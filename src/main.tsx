import React from "react";
import { render } from "ink";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { buildRegistry } from "./extensions.js";
import { runPrint } from "./print.js";
import { App } from "./ui/App.js";
import { VERSION } from "./version.js";

const HELP = `diy.agent ${VERSION} - your DIY terminal coding agent, powered by Gemini

Usage:
  diy.agent                      Start an interactive session in this folder
  diy.agent "task"               Start a session and run this task first
  diy.agent --print "task"       Run one task without the UI and print the answer (for scripts)

Options:
  -p, --print <task>   Non-interactive mode (tools run without asking)
  -m, --model <name>   Model to use (default: gemini-3.5-flash; provider/model for extension providers)
      --yolo           Run commands without asking for approval
  -e, --extension <f>  Load an extension file for this run (can repeat)
      --no-extensions  Don't load extensions from ~/.diy-agent/extensions
  -v, --version        Show the version
  -h, --help           Show this help

API key: set up on first run (saved in ~/.diy-agent/config.json),
         or set the GEMINI_API_KEY environment variable.
`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: "string", short: "p" },
      model: { type: "string", short: "m" },
      yolo: { type: "boolean" },
      extension: { type: "string", short: "e", multiple: true },
      "no-extensions": { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (err) {
  console.error((err as Error).message);
  console.error("Run diy.agent --help to see the options.");
  process.exit(1);
}
const { values, positionals } = parsed;

if (values.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (values.version) {
  console.log(VERSION);
  process.exit(0);
}

const config = loadConfig();
if (values.model) config.model = values.model;
const cwd = process.cwd();
const registry = await buildRegistry(config, cwd, values.extension ?? [], !values["no-extensions"]);

if (values.print !== undefined) {
  const task = [values.print, ...positionals].join(" ").trim();
  if (!task) {
    console.error('Give a task, for example: diy.agent --print "explain this project"');
    process.exit(1);
  }
  process.exit(await runPrint(task, config, registry, cwd));
}

if (!process.stdin.isTTY) {
  console.error('diy.agent needs an interactive terminal. For scripts, use: diy.agent --print "your task"');
  process.exit(1);
}

const initialPrompt = positionals.join(" ").trim() || undefined;
const app = render(<App config={config} registry={registry} cwd={cwd} autoApprove={Boolean(values.yolo)} initialPrompt={initialPrompt} />, {
  exitOnCtrlC: false,
});
await app.waitUntilExit();
process.stdout.write("\nBye! 👋\n");
process.exit(0);
