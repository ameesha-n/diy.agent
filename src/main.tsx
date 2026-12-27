import React from "react";
import { render } from "ink";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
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
  -m, --model <name>   Gemini model to use (default: gemini-3.5-flash)
      --yolo           Run commands without asking for approval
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

if (values.print !== undefined) {
  const task = [values.print, ...positionals].join(" ").trim();
  if (!task) {
    console.error('Give a task, for example: diy.agent --print "explain this project"');
    process.exit(1);
  }
  process.exit(await runPrint(task, config, cwd));
}

if (!process.stdin.isTTY) {
  console.error('diy.agent needs an interactive terminal. For scripts, use: diy.agent --print "your task"');
  process.exit(1);
}

const initialPrompt = positionals.join(" ").trim() || undefined;
const app = render(<App config={config} cwd={cwd} autoApprove={Boolean(values.yolo)} initialPrompt={initialPrompt} />, {
  exitOnCtrlC: false,
});
await app.waitUntilExit();
process.stdout.write("\nBye! 👋\n");
process.exit(0);
